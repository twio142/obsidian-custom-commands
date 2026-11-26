import type { EditorView } from '@codemirror/view';
import type {
  Editor,
  EditorPosition,
  TAbstractFile,
  WorkspaceLeaf,
} from 'obsidian';
import { CharCategory, EditorSelection } from '@codemirror/state';
// @ts-expect-error electron
import { remote } from 'electron';
import {
  Notice,
  Plugin,
  TFile,
} from 'obsidian';

// Interfaces
interface CustomCommandsSettings {
  [key: string]: any
}

const DEFAULT_SETTINGS: CustomCommandsSettings = {};

// Helper functions
function onElement(
  el: EventTarget,
  event: string,
  selector: string,
  listener: (this: HTMLElement, ev: any, delegateTarget: HTMLElement) => any,
  options?: boolean | AddEventListenerOptions,
) {
  (el as any).on(event, selector, listener, options);
  return () => (el as any).off(event, selector, listener, options);
}

async function sleepUntil(
  f: () => any,
  timeoutMs: number = 2000,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const timeWas = new Date();
    const wait = setInterval(() => {
      const _f = f();
      if (_f) {
        clearInterval(wait);
        resolve(_f);
      } else if (Date.now() - timeWas.getTime() > timeoutMs) {
        clearInterval(wait);
        reject(new Error('timed out'));
      }
    }, 20);
  });
}

// Main plugin class
export default class CustomCommands extends Plugin {
  settings!: CustomCommandsSettings;

  async onload() {
    // hide window buttons on macOS
    const w = remote.getCurrentWindow() as any;
    if (w.setWindowButtonVisibility) {
      w.setWindowButtonVisibility(false);
    }

    // sync window background with theme
    // skipped outside Electron (e.g. Obsidian in a browser shim), where there are no native windows
    if (w.setBackgroundColor) {
      let bgColor = '';
      const syncWindows = () => {
        bgColor = getComputedStyle(document.body)
          .getPropertyValue('--background-primary')
          .trim()
          || getComputedStyle(document.body).backgroundColor;
        remote.BrowserWindow.getAllWindows().forEach((win: any) => win.setBackgroundColor(bgColor));
      };
      const onWindowCreated = (_e: any, win: any) => win.setBackgroundColor(bgColor);
      syncWindows();
      remote.app.on('browser-window-created', onWindowCreated);
      this.registerEvent(this.app.workspace.on('css-change', syncWindows)); // re-sync on theme change
      this.register(() => remote.app.removeListener('browser-window-created', onWindowCreated));
    }

    this.registerMarkdownPostProcessor((el) => {
      el.findAll('a.footnote-link').forEach((footnote) => {
        // remove brackets around footnote links
        const text = footnote.textContent || '';
        if (text.startsWith('[') && text.endsWith(']')) {
          footnote.textContent = text.slice(1, -1);
        }
      });
    });

    this.registerEvent(
      this.app.workspace.on('active-leaf-change', (l: WorkspaceLeaf | null) => {
        if (l && l.view.getViewType() === 'outline') {
          // sync focused item in outline with cursor position
          const { tree, cachedHeadingDom } = l.view as any;
          const { focusedItem } = tree;
          const activeItem = cachedHeadingDom.find((h: any) =>
            h.selfEl.classList.contains('is-active'),
          );
          if (focusedItem !== activeItem)
            tree.setFocusedItem(activeItem);
        } else if (l && l.view.getViewType() === 'claudian-view') {
          (l.view.containerEl.querySelector('.claudian-input') as HTMLElement)?.focus();
        }
      }),
    );

    this.registerEvent(
      // after a new note is renamed, update its heading
      this.app.vault.on('rename', (file: TAbstractFile, oldPath: string) => {
        if (!(file instanceof TFile))
          return;
        if (oldPath === 'Untitled.md' && file.stat.size === 10) {
          const title = file.basename.replace(/^./, c => c.toUpperCase());
          this.app.vault.process(file, data =>
            data.trim() === '# Untitled'
              ? `# ${title}\n`
              : data);
        }
      }),
    );

    this.register(
      onElement(
        document as any,
        'click',
        `.markdown-rendered button.copy-code-button,
        .markdown-source-view .cm-line .cm-indent`,
        this.#clickListener.bind(this),
      ),
    );
    this.register(
      onElement(
        document as any,
        'mouseover',
        '.markdown-source-view .cm-line .cm-indent',
        this.#mouseListener.bind(this),
      ),
    );
    this.register(
      onElement(
        document as any,
        'mouseout',
        '.markdown-source-view .cm-line .cm-indent',
        this.#mouseListener.bind(this),
      ),
    );

    this.registerDomEvent(document, 'keydown', this.#keydownListener.bind(this));

    // stop Cmd+C / Cmd+X from copying or cutting the whole line when nothing is selected
    const blockEmptyLineCopy = (evt: ClipboardEvent) => {
      if (!(evt.target as HTMLElement | null)?.closest?.('.cm-editor'))
        return;
      const editor = this.app.workspace.activeEditor?.editor;
      if (!editor || editor.somethingSelected())
        return;
      evt.preventDefault();
      evt.stopImmediatePropagation();
    };
    this.registerDomEvent(document, 'copy', blockEmptyLineCopy, { capture: true });
    this.registerDomEvent(document, 'cut', blockEmptyLineCopy, { capture: true });

    // keybindings inside the separate settings window (its own document/realm)
    const settingsKeydown = this.#settingsKeydown.bind(this);
    const onSettingsWindow = async (_e: any, win: any) => {
      const id = win.webContents?.id;
      let sw: any;
      try {
        // wait for Obsidian to populate app.setting.win for this window
        sw = await sleepUntil(() => {
          const s = (this.app as any).setting?.win;
          return s?.electronWindow?.webContents?.id === id
            ? s
            : null;
        }, 3000);
      } catch {
        return; // not the settings window
      }
      sw.document.addEventListener('keydown', settingsKeydown, true);
    };
    remote.app.on('browser-window-created', onSettingsWindow);
    this.register(() => {
      remote.app.removeListener('browser-window-created', onSettingsWindow);
      (this.app as any).setting?.win?.document?.removeEventListener('keydown', settingsKeydown, true);
    });

    await this.loadSettings();

    this.addCommand({
      id: 'bold',
      name: 'Toggle bold',
      editorCallback: editor => this.toggleStyle(editor, 'strong'),
    });
    this.addCommand({
      id: 'italic',
      name: 'Toggle italic',
      editorCallback: editor => this.toggleStyle(editor, 'em'),
    });
    this.addCommand({
      id: 'strikethrough',
      name: 'Toggle strikethrough',
      editorCallback: editor => this.toggleStyle(editor, 'strikethrough'),
    });
    this.addCommand({
      id: 'code',
      name: 'Toggle code',
      editorCallback: editor => this.toggleStyle(editor, 'inline-code'),
    });
    this.addCommand({
      id: 'html-comment',
      name: 'Toggle HTML comment',
      editorCallback: editor => this.toggleStyle(editor, 'comment'),
    });
    this.addCommand({
      id: 'highlight',
      name: 'Toggle highlight',
      editorCallback: editor => this.toggleStyle(editor, 'highlight'),
    });
    this.addCommand({
      id: 'html-underline',
      name: 'Underline',
      editorCallback: editor => this.toggleTag(editor, 'u'),
    });
    this.addCommand({
      id: 'link',
      name: 'Toggle link',
      editorCallback: editor => this.toggleLink(editor),
    });
    this.addCommand({
      id: 'heading-0',
      name: 'Unset heading',
      editorCallback: editor => this.toggleHeading(editor),
    });
    this.addCommand({
      id: 'heading-1',
      name: 'Toggle heading 1',
      editorCallback: editor => this.toggleHeading(editor, 1),
    });
    this.addCommand({
      id: 'heading-2',
      name: 'Toggle heading 2',
      editorCallback: editor => this.toggleHeading(editor, 2),
    });
    this.addCommand({
      id: 'heading-3',
      name: 'Toggle heading 3',
      editorCallback: editor => this.toggleHeading(editor, 3),
    });
    this.addCommand({
      id: 'heading-4',
      name: 'Toggle heading 4',
      editorCallback: editor => this.toggleHeading(editor, 4),
    });
    this.addCommand({
      id: 'heading-5',
      name: 'Toggle heading 5',
      editorCallback: editor => this.toggleHeading(editor, 5),
    });
    this.addCommand({
      id: 'heading-6',
      name: 'Toggle heading 6',
      editorCallback: editor => this.toggleHeading(editor, 6),
    });
    this.addCommand({
      id: 'select-next-match',
      name: 'Add cursor at next match',
      editorCallback: editor => this.selectNextMatch(editor),
    });
    this.addCommand({
      id: 'delete-note',
      name: 'Delete current note',
      callback: () => this.deleteNote(),
    });
    this.addCommand({
      id: 'navigate-top',
      name: 'Navigate to top',
      callback: () => this.navigate('top'),
    });
    this.addCommand({
      id: 'navigate-bottom',
      name: 'Navigate to bottom',
      callback: () => this.navigate('bottom'),
    });
    this.addCommand({
      id: 'navigate-left',
      name: 'Navigate to left',
      callback: () => this.navigate('left'),
    });
    this.addCommand({
      id: 'navigate-right',
      name: 'Navigate to right',
      callback: () => this.navigate('right'),
    });
    this.addCommand({
      id: 'close',
      name: 'Close',
      callback: () => this.closeEditor(),
    });
    this.addCommand({
      id: 'new-note-in-path',
      name: 'Create new note in path',
      callback: () => this.newNoteInPath(),
    });
    this.addCommand({
      id: 'new-tab',
      name: 'New tab',
      callback: () => {
        (this.app as any).commands.executeCommandById('workspace:new-tab');
        (this.app as any).commands.executeCommandById(
          'obsidian-another-quick-switcher:search-command_floating-search',
        );
      },
    });

    console.log('Custom Commands Plugin loaded.');
  }

  async onunload() {
    const w = remote.getCurrentWindow() as any;
    if (w.setWindowButtonVisibility)
      w.setWindowButtonVisibility(true);
    console.log('Custom Commands Plugin unloaded.');
  }

  async loadSettings() {
    this.settings = Object.assign(
      {},
      DEFAULT_SETTINGS,
      await this.loadData(),
    );
  }

  /* wrap selection with prefix and suffix strings */
  wrapSelection(
    beforeStr: string,
    afterStr: string,
    editor: Editor,
  ): { anchor: EditorPosition, head: EditorPosition } | void {
    const pos = editor.getCursor();
    let selection: [EditorPosition, EditorPosition] = [
      editor.getCursor('from'),
      editor.getCursor('to'),
    ];
    let selectedText = editor.getSelection();
    if (!editor.somethingSelected()) {
      const wordAt = editor.wordAt(pos);
      pos.ch += beforeStr.length;
      if (wordAt) {
        selection = [wordAt.from, wordAt.to];
        selectedText = editor.getRange(wordAt.from, wordAt.to);
      }
    }
    editor.replaceRange(beforeStr + selectedText + afterStr, ...selection);
    if (!editor.somethingSelected())
      return { anchor: pos, head: pos };
  }

  /* toggle HTML tag under cursor */
  toggleTag(editor: Editor, tagName: string) {
    let endSelection;
    const pos = editor.getCursor();
    const line = editor.getLine(pos.line);
    const checkTagOpen = new RegExp(`<${tagName}>(?!.*</${tagName}>)`);
    const checkTagClose = new RegExp(`(?!<${tagName}>.*)</${tagName}>`);
    let tagOpen, tagClose;
    tagOpen = line.slice(0, pos.ch + tagName.length + 1).match(checkTagOpen);
    tagClose = line.slice(pos.ch + tagName.length + 1).match(checkTagClose);
    if (tagOpen && tagClose) {
      const newStr = editor
        .getLine(pos.line)
        .slice(
          tagOpen.index! + tagOpen[0].length,
          pos.ch + tagName.length + 1 + tagClose.index!,
        );
      editor.replaceRange(
        newStr,
        { line: pos.line, ch: tagOpen.index! },
        {
          line: pos.line,
          ch: pos.ch + tagName.length + 1 + tagClose.index! + tagClose[0].length,
        },
      );
      pos.ch -= Math.min(pos.ch - tagOpen.index!, tagOpen[0].length);
      endSelection = { anchor: pos, head: pos };
    } else {
      tagOpen = line.slice(0, pos.ch - tagName.length - 1).match(checkTagOpen);
      tagClose = line.slice(pos.ch - tagName.length - 1).match(checkTagClose);
      if (tagOpen && tagClose) {
        const newStr = editor
          .getLine(pos.line)
          .slice(
            tagOpen.index! + tagOpen[0].length,
            pos.ch - tagName.length - 1 + tagClose.index!,
          );
        editor.replaceRange(
          newStr,
          { line: pos.line, ch: tagOpen.index! },
          {
            line: pos.line,
            ch: pos.ch - tagName.length - 1 + tagClose.index! + tagClose[0].length,
          },
        );
        pos.ch -= Math.max(0, tagName.length + 1 - tagClose.index!) + tagOpen[0].length;
        endSelection = { anchor: pos, head: pos };
      } else {
        endSelection = this.wrapSelection(
          `<${tagName}>`,
          `</${tagName}>`,
          editor,
        );
      }
    }
    if (endSelection)
      editor.setSelection(endSelection.anchor, endSelection.head);
  }

  /* toggle markdown style under cursor */
  toggleStyle(editor: Editor, style: string) {
    const map: { [key: string]: [string, string] } = {
      'strong': ['**', '**'],
      'em': ['*', '*'],
      'comment': ['<!-- ', ' -->'],
      'strikethrough': ['~~', '~~'],
      'highlight': ['==', '=='],
      'inline-code': ['`', '`'],
    };
    let cursor: EditorPosition | undefined;
    const positions: EditorPosition[] = [];
    // document range of a rendered element; replaces the internal `dom.cmView`,
    // which newer CodeMirror no longer attaches to DOM nodes
    const span = (el: Element) => {
      const posAtStart: number = (editor as any).cm.posAtDOM(el, 0);
      return { posAtStart, posAtEnd: posAtStart + (el.textContent?.length ?? 0), dom: el };
    };
    if (!editor.somethingSelected()) {
      cursor = editor.getCursor();
      // look up the DOM at the editor cursor, not the window selection,
      // which can point elsewhere (e.g. when run from vim's command line)
      const { node: domNode } = (editor as any).cm.domAtPos(editor.posToOffset(cursor));
      const el = domNode.nodeType === Node.TEXT_NODE
        ? domNode.parentElement
        : domNode;
      const node = el?.closest(`.cm-${style}`);
      if (node) {
        const range: any[] = [
          span(node),
        ];
        if (style === 'comment') {
          positions.push(
            editor.offsetToPos(span(node).posAtStart),
            editor.offsetToPos(span(node).posAtEnd),
          );
          const text = editor
            .getRange(...(positions as [EditorPosition, EditorPosition]))
            .replace(/^<!-- *| *-->$/g, '');
          editor.replaceRange(
            text,
            ...(positions as [EditorPosition, EditorPosition]),
          );
          return;
        } else if (node.matches('.cm-formatting')) {
          if (
            node.nextElementSibling?.matches(`.cm-${style}:not(.cm-formatting)`)
            && node.nextElementSibling.nextElementSibling?.matches(`.cm-${style}.cm-formatting`)
          ) {
            range.push(
              span(node.nextElementSibling),
              span(node.nextElementSibling.nextElementSibling),
            );
          } else if (
            node.previousElementSibling?.matches(`.cm-${style}:not(.cm-formatting)`)
            && node.previousElementSibling.previousElementSibling?.matches(`.cm-${style}.cm-formatting`)
          ) {
            range.push(
              span(node.previousElementSibling),
              span(node.previousElementSibling.previousElementSibling),
            );
          }
        } else if (
          node.previousElementSibling?.matches(`.cm-${style}.cm-formatting`)
          && node.nextElementSibling?.matches(`.cm-${style}.cm-formatting`)
        ) {
          range.push(
            span(node.previousElementSibling),
            span(node.nextElementSibling),
          );
        }
        if (range.length === 3) {
          range.sort((a, b) => a.posAtStart - b.posAtStart);
          positions.push(
            editor.offsetToPos(range[0].posAtStart),
            editor.offsetToPos(range[2].posAtEnd),
          );
          let newOffset = Math.max(
            editor.posToOffset(cursor) - range[0].dom.textContent.length,
            range[0].posAtStart,
          );
          newOffset = Math.min(
            newOffset,
            range[2].posAtStart - range[0].dom.textContent.length,
          );
          editor.replaceRange(
            range[1].dom.textContent,
            ...(positions as [EditorPosition, EditorPosition]),
          );
          editor.setCursor(editor.offsetToPos(newOffset));
          return;
        }
      }
      const wordAt = editor.wordAt(cursor);
      if (!wordAt)
        return;
      positions.push(wordAt.from, wordAt.to);
      cursor.ch += map[style][0].length;
    } else {
      positions.push(editor.getCursor('from'), editor.getCursor('to'));
    }
    const text = editor.getRange(
      ...(positions as [EditorPosition, EditorPosition]),
    );
    editor.replaceRange(
      map[style][0] + text + map[style][1],
      ...(positions as [EditorPosition, EditorPosition]),
    );
    if (cursor)
      editor.setCursor(cursor);
  }

  /* toggle link under cursor */
  toggleLink(editor: Editor) {
    let endPos: EditorPosition | undefined;
    const pos = editor.getCursor();
    const line = editor.getLine(pos.line);
    const selection = (editor as any).cm.root.getSelection();
    if (selection.focusNode.parentElement.closest('.cm-link, .cm-url')) {
      const re = /\[([^\]]*)\]\([^)]*\)/;
      let x = 0;
      let match = re.exec(line.slice(x));
      while (match) {
        if (
          (pos.ch >= x + match.index && pos.ch < x + match.index + match[0].length)
          || (pos.ch > x + match.index && pos.ch <= x + match.index + match[0].length)
        ) {
          editor.replaceRange(
            match[1],
            { line: pos.line, ch: x + match.index },
            { line: pos.line, ch: x + match.index + match[0].length },
          );
          if (pos.ch >= x + match.index + match[1].length) {
            pos.ch = x + match.index + match[1].length - 1;
          } else if (pos.ch > x + match.index + 1) {
            pos.ch -= 1;
          } else {
            pos.ch = x + match.index;
          }
          endPos = pos;
          break;
        } else {
          x += match.index + match[0].length;
          match = re.exec(line.slice(x));
        }
      }
    } else if (selection.focusNode.parentElement.closest('.cm-hmd-internal-link')) {
      const re = /\[\[(.*?)\]\]/;
      let x = 0;
      let match = re.exec(line.slice(x));
      while (match) {
        if (
          pos.ch >= x + match.index
          && pos.ch < x + match.index + match[0].length
        ) {
          if (match[1].includes('|'))
            match[1] = match[1].split('|')[1];
          editor.replaceRange(
            match[1],
            { line: pos.line, ch: x + match.index },
            { line: pos.line, ch: x + match.index + match[0].length },
          );
          if (pos.ch >= x + match.index + match[1].length) {
            pos.ch = x + match.index + match[1].length - 1;
          } else if (pos.ch > x + match.index + 2) {
            pos.ch -= 2;
          } else {
            pos.ch = x + match.index;
          }
          endPos = pos;
          break;
        } else {
          x += match.index + match[0].length;
          match = re.exec(line.slice(x));
        }
      }
    } else {
      if (selection.type === 'Caret') {
        const wordAt = editor.wordAt(pos);
        if (wordAt)
          editor.setSelection(wordAt.from, wordAt.to);
      }
      (this.app as any).commands.executeCommandById('editor:insert-link');
    }
    if (endPos)
      editor.setCursor(endPos);
  }

  /* toggle heading level */
  toggleHeading(editor: Editor, level?: number) {
    const line = editor.getLine(editor.getCursor().line);
    (editor as any).setHeading(
      !level || new RegExp(`^#{${level}} `).test(line)
        ? 0
        : level,
    );
  }

  /* add a cursor at the next match of the selection (like vim `*`);
     with no selection, select the word under the cursor first */
  selectNextMatch(editor: Editor) {
    const view = (editor as any).cm as EditorView;
    const { state } = view;
    const ranges = [...state.selection.ranges];
    const { mainIndex } = state.selection;
    let main = ranges[mainIndex];
    // a word picked from an empty cursor only matches whole words, as in vim
    let wholeWord = false;
    if (main.empty) {
      const word = state.wordAt(main.head);
      if (!word)
        return;
      main = ranges[mainIndex] = EditorSelection.range(word.from, word.to);
      wholeWord = true;
    }
    const query = state.sliceDoc(main.from, main.to);
    const text = state.doc.toString();
    const isWord = (pos: number) =>
      pos >= 0 && pos < text.length
      && state.charCategorizer(pos)(text[pos]) === CharCategory.Word;
    const taken = (from: number, to: number) =>
      ranges.some(r => r.from < to && r.to > from);
    const accept = (from: number) => {
      const to = from + query.length;
      return !taken(from, to) && (!wholeWord || (!isWord(from - 1) && !isWord(to)));
    };
    // search forward from the main selection, wrapping around to the top
    let found = -1;
    for (let i = text.indexOf(query, main.to); i !== -1; i = text.indexOf(query, i + 1)) {
      if (accept(i)) {
        found = i;
        break;
      }
    }
    if (found === -1) {
      for (let i = text.indexOf(query); i !== -1 && i < main.from; i = text.indexOf(query, i + 1)) {
        if (accept(i)) {
          found = i;
          break;
        }
      }
    }
    if (found !== -1)
      ranges.push(EditorSelection.range(found, found + query.length));
    view.dispatch({
      // the new match becomes the main selection, so the next run continues from it
      selection: EditorSelection.create(ranges, found !== -1
        ? ranges.length - 1
        : mainIndex),
      scrollIntoView: true,
    });
  }

  /* show notification */
  notify(message: string, timeout: number = 1000) {
    // eslint-disable-next-line no-new
    new Notice(message, timeout);
  }

  /* navigate up/down in command palette or quick switcher */
  #navigateInList(direction: 'up' | 'down') {
    if ((document.activeElement?.matches('input, textarea') || document.querySelector('.suggestion-container'))) {
      const key = `arrow${direction}`;
      document.dispatchEvent(new KeyboardEvent('keydown', { key }));
      return true;
    }
    return false;
  }

  /* navigate between panes, tabs, or splits */
  navigate(direction: 'top' | 'bottom' | 'left' | 'right') {
    if (['top', 'bottom'].includes(direction)) {
      const map = { bottom: 'down', top: 'up' };
      if (this.#navigateInList(map[direction as 'top' | 'bottom'] as 'up' | 'down'))
        return;
    }
    const { workspace, commands } = this.app as any;
    if (workspace.getAdjacentLeafInDirection(workspace.activeLeaf, direction)) { // navigate to adjacent leaf
      commands.executeCommandById(`editor:focus-${direction}`);
    } else if (direction === 'right') {
      if (workspace.activeTabGroup.currentTab < workspace.activeTabGroup.children.length - 1) { // navigate to next tab, if any
        commands.executeCommandById(`workspace:next-tab`);
      } else if (!workspace.rightSplit.collapsed) { // navigate to sidebar, if opened
        const split = workspace.rightSplit.children[0] as any;
        workspace.setActiveLeaf(split.children[split.currentTab], {
          focus: true,
        });
      } else {
        const header = workspace.activeLeaf.tabHeaderEl;
        if (header?.matches('.is-active.mod-active'))
          header.click();
      }
    } else if (direction === 'left') {
      if (workspace.activeTabGroup.currentTab > 0) {
        commands.executeCommandById(`workspace:previous-tab`);
      } else if (!workspace.leftSplit.collapsed) {
        const split = workspace.leftSplit.children[0] as any;
        workspace.setActiveLeaf(split.children[split.currentTab], {
          focus: true,
        });
      } else {
        const header = workspace.activeLeaf.tabHeaderEl;
        if (header?.matches('.is-active.mod-active'))
          header.click();
      }
    }
  }

  /* create new note in current note's folder */
  newNoteInPath() {
    const activeLeaf = this.app.workspace.getLeaf();
    if (!activeLeaf || !(activeLeaf.view as any).file)
      return;
    const { parent } = (activeLeaf.view as any).file;
    (this.app.fileManager as any)
      .createNewMarkdownFile(parent)
      .then((file: TFile) => activeLeaf.openFile(file));
  }

  /* smart close */
  closeEditor() {
    const { activeLeaf } = this.app.workspace;
    if (!activeLeaf)
      return;
    const { view, history } = activeLeaf as any;
    const onlyOne
      = (this.app.workspace.rootSplit as any).children.length === 1
        && (this.app.workspace.rootSplit as any).children[0].children.length === 1
        && (this.app.workspace as any).activeTabGroup.children.length === 1;
    if (onlyOne && (view as any).emptyStateEl) { // if only one empty tab, close window
      window.close();
    } else if (onlyOne && history.backHistory.length > 0) { // if only one tab with history, go back
      (this.app as any).commands.executeCommandById('app:go-back');
    } else { // close current tab
      (this.app as any).commands.executeCommandById('workspace:close');
    }
  }

  /* move note to trash and close current tab */
  deleteNote() {
    const file = this.app.workspace.getActiveFile();
    if (!file)
      return;
    this.closeEditor();
    this.app.fileManager.trashFile(file);
  }

  /* fold/unfold sublists under current indent level */
  foldSublists(target: HTMLElement) {
    const getLevel = (el: HTMLElement) =>
      el?.querySelector('span[class*="cm-list-"]')
        ? el.querySelectorAll('.cm-indent').length + 1
        : 0;
    const indent = target;
    if (!indent.parentElement)
      return;
    const level = Array.from(indent.parentElement.children).indexOf(indent) + 1;
    const currentLine = target.closest('.cm-line');
    if (!currentLine)
      return;
    const subLists: HTMLElement[] = [];
    let line = currentLine.previousElementSibling as HTMLElement;
    while (line && getLevel(line) > level) {
      if (line.querySelector('.cm-fold-indicator'))
        subLists.unshift(line.querySelector('.cm-fold-indicator') as HTMLElement);
      line = line.previousElementSibling as HTMLElement;
    }
    line = currentLine as HTMLElement;
    while (line && getLevel(line) > level) {
      if (line.querySelector('.cm-fold-indicator'))
        subLists.push(line.querySelector('.cm-fold-indicator') as HTMLElement);
      line = line.nextElementSibling as HTMLElement;
    }
    if (subLists.length === 0)
      return;
    const shouldFold = subLists.some(l => !l.classList.contains('is-collapsed'));
    subLists.forEach((l) => {
      const isCollapsed = l.classList.contains('is-collapsed');
      if (shouldFold !== isCollapsed)
        l.click();
    });
  }

  #clickListener(event: MouseEvent) {
    const target = event.target as HTMLElement;
    if (target.matches('.markdown-source-view .cm-line .cm-indent')) {
      // click on indent to fold/unfold sublists
      event.preventDefault();
      this.foldSublists(target);
    } else if (target.closest('.markdown-rendered button.copy-code-button')) {
      // show animation after clicking copy code button
      const button = target.closest('.markdown-rendered button.copy-code-button');
      if (!button)
        return;
      button.classList.add('copied');
      setTimeout(() => button.classList.remove('copied'), 2000);
    }
  }

  #mouseListener(event: MouseEvent) {
    const target = event.target as HTMLElement;
    if (target.matches('.markdown-source-view .cm-line .cm-indent')) {
      // highlight indent line on hover
      event.preventDefault();
      const indent = target;
      if (!indent.parentElement)
        return;
      const level = Array.from(indent.parentElement.children).indexOf(indent) + 1;
      const selector = `span.cm-indent:nth-child(${level})`;
      const currentLine = target.closest('.cm-line');
      if (!currentLine)
        return;
      const line = currentLine as HTMLElement;
      const idt: (HTMLElement | null)[] = [
        line.querySelector(selector),
      ];
      let nextLine = line.previousElementSibling as HTMLElement;
      while (nextLine && nextLine.querySelector(selector)) {
        idt.push(nextLine.querySelector(selector));
        nextLine = nextLine.previousElementSibling as HTMLElement;
      }
      nextLine = line.nextElementSibling as HTMLElement;
      while (nextLine && nextLine.querySelector(selector)) {
        idt.push(nextLine.querySelector(selector));
        nextLine = nextLine.nextElementSibling as HTMLElement;
      }
      idt.forEach(i =>
        i?.classList[event.type === 'mouseover'
          ? 'add'
          : 'remove']('cm-active-indent'),
      );
    }
  }

  #settingsKeydown(e: KeyboardEvent) {
    const setting = (this.app as any).setting;
    const doc = setting?.win?.document as Document | undefined;
    if (!doc)
      return;
    const active = doc.activeElement as HTMLElement | null;
    // Tab/Enter in the settings search bar -> focus the active tab (fallback: first)
    if (
      (e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey
      && active?.matches('.vertical-tab-header input, input.search-input')
    ) {
      const nav = doc.querySelector('.vertical-tab-nav-item.setting-search-result-tab')
        || doc.querySelector('.vertical-tab-nav-item.is-active')
        || doc.querySelector('.vertical-tab-nav-item');
      if (nav) {
        e.preventDefault();
        e.stopImmediatePropagation();
        (nav as HTMLElement).focus();
      }
      return;
    }
    // Ctrl-n / Ctrl-p -> Down / Up
    if (e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'n' || e.key === 'p')) {
      e.preventDefault();
      const key = e.key === 'n'
        ? 'ArrowDown'
        : 'ArrowUp';
      (active || doc).dispatchEvent(new KeyboardEvent('keydown', {
        key,
        code: key,
        bubbles: true,
        cancelable: true,
      }));
      return;
    }
    if (
      active
      && (['INPUT', 'TEXTAREA'].includes(active.tagName)
        || active.matches('[contenteditable="true"], [role="textbox"]'))
    ) {
      return; // inserting text
    }
    // q -> close window
    if (e.key === 'q' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setting.close();
    }
  }

  #keydownListener(e: KeyboardEvent) {
    // NOTE: getLeaf() only returns editor leaf, not sidebar leaf
    // so activeLeaf is still needed
    const { activeLeaf } = this.app.workspace;
    if (!activeLeaf)
      return;
    const view = activeLeaf.view as any;
    const type = view.getViewType();
    const { tree, containerEl: pane } = view;
    if (e.metaKey && e.key === 'c' && type === 'file-explorer') {
      // copy full path of file/folder in file explorer
      const basePath = (this.app.vault.adapter as any).basePath;
      const text = `${basePath}/${tree.focusedItem.file.path}`;
      navigator.clipboard.writeText(text);
      return;
    }
    if (['j', 'k'].includes(e.key) && e.ctrlKey) {
      const map = { j: 'down', k: 'up' };
      if (this.#navigateInList(map[e.key as 'j' | 'k'] as 'down' | 'up')) {
        e.preventDefault();
        return;
      }
    } else if (
      pane?.closest('.mod-sidedock')
      && ['n', 'p'].includes(e.key) && e.ctrlKey
    ) {
      // navigate to next/previous tab in side dock
      const tab = (activeLeaf as any).tabHeaderEl;
      if (e.key === 'p') {
        (tab.previousElementSibling || tab.parentElement.lastElementChild).click();
      } else {
        (tab.nextElementSibling || tab.parentElement.firstElementChild).click();
      }
      return;
    } else if (
      (document.activeElement as HTMLElement).matches('textarea.claudian-input')
      && e.key === 'c' && e.ctrlKey
    ) {
      // move focus from input to messages in Claudian
      pane.querySelector('.claudian-messages-focusable')?.focus();
    } else if (
      ['INPUT', 'TEXTAREA'].includes((document.activeElement as HTMLElement).tagName)
      || document.activeElement?.matches('[class*="metadata-input"], [role="textbox"], [contenteditable="true"]')
      || document.querySelector('.jl.popover, .vimium-marker')
      || !pane
      || pane.querySelector('.has-focus.is-being-renamed')
      || e.ctrlKey
      || e.altKey
      || e.metaKey
    ) {
      return;
    }
    if (view.metadataEditor?.hasPropertyFocused()) {
      if (e.key === 'd') {
        // delete selected properties in metadata editor
        const properties: any[] = [];
        const editor = view.metadataEditor;
        if (editor.selectedLines.size) {
          editor.selectedLines.values().forEach((p: any) => properties.push(p));
        } else {
          const focused = editor.rendered.find(
            (p: any) => p.containerEl === document.activeElement,
          );
          properties.push(focused);
        }
        editor.removeProperties(properties);
      }
      return;
    } else if (document.activeElement?.matches('.metadata-properties-heading')) {
      if (e.key === 'l' || e.key === 'o') // collapse/expand properties
        (document.activeElement as HTMLElement).click();
      return;
    }
    if (type === 'claudian-view') { // Claudian
      pane.querySelector('.claudian-messages-focusable')?.focus();
    } else if (![
      'markdown',
      'kanban',
      'canvas',
      'lineage',
      'pdf',
      'empty',
      'bases',
    ].includes(type)) { // sidebars
      e.preventDefault();
      switch (e.key) {
        case 'h': // navigate to parent
          tree?.onKeyArrowLeft(e);
          break;
        case 'j':
        case 'J': // navigate down
          tree?.onKeyArrowDown(e);
          break;
        case 'k':
        case 'K': // navigate up
          tree?.onKeyArrowUp(e);
          break;
        case 'l':
        case 'o':
          if (tree) {
            const focused = tree.focusedItem;
            if (focused.collapsible) {
              if (e.key === 'o' || type === 'file-explorer') { // toggle collapse
                focused.toggleCollapsed();
              } else { // open
                tree.onKeyOpen(e);
              }
            } else { // open file and close sidebar
              tree.onKeyOpen(e);
              if (type === 'file-explorer')
                (this.app as any).commands.executeCommandById('app:toggle-left-sidebar');
            }
          }
          break;
        case 'L':
        case 'O': // open file in new tab
          pane.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Enter',
              metaKey: true,
              shiftKey: false,
            }),
          );
          if (type === 'file-explorer')
            (this.app as any).commands.executeCommandById('app:toggle-left-sidebar');
          break;
        case 'd':
          if (type === 'file-explorer') {
            if (document.querySelector('.mod-confirmation')) { // confirm delete
              (document.querySelector('.mod-confirmation button.mod-warning') as HTMLElement).click();
            } else { // delete file/folder
              tree.handleDeleteSelectedItems(e);
            }
          }
          break;
        case 'r':
          if (type === 'file-explorer') // rename file/folder
            tree.handleRenameFocusedItem(e);
          break;
        case 'a':
        case 'A':
          if (type === 'file-explorer') { // create new file/folder
            let target = tree.focusedItem.file;
            if (target) {
              target = target.children ? target : target.parent;
              const func = `createNew${e.shiftKey ? 'Folder' : 'MarkdownFile'}`;
              (this.app.fileManager as any)[func](target).then(
                (file: TFile) => {
                  const folderItem = pane.querySelector(`.tree-item-self[data-path="${target.path}"]`);
                  if (folderItem?.parentElement?.matches('.is-collapsed'))
                    (folderItem as HTMLElement).click();
                  sleepUntil(
                    () => view.fileItems[file.path],
                    1000,
                  ).then((item) => {
                    tree.setFocusedItem(item);
                    tree.handleRenameFocusedItem(e);
                  });
                },
              );
            }
          }
          break;
        case 'P':
          if (type === 'file-explorer') {
            const hoverEditor = (this.app as any).plugins.plugins['obsidian-hover-editor'];
            const { activePopovers } = hoverEditor;
            if (activePopovers.length === 1) {
              const p = activePopovers[0];
              const l = p.leaves()[0];
              if (l.view.file.path === tree.focusedItem.file.path) {
                this.app.workspace.setActiveLeaf(l, { focus: true });
                return;
              } else {
                p.hide();
              }
            } else {
              hoverEditor.activePopovers.forEach((p: any) => p.hide());
            }
            hoverEditor
              .spawnPopover()
              .openFile(tree.focusedItem.file);
          }
          break;
        case 'y': {
          let text: string;
          if (type === 'file-explorer') {
            text = tree.focusedItem.file.path.replace(/\.md$/, '');
          } else {
            text = tree.focusedItem.innerEl.textContent;
          }
          navigator.clipboard.writeText(text);
          this.notify(`Yanked: ${text}`);
          break;
        }
        case 'Y':
          if (type === 'file-explorer') {
            const basePath = (this.app.vault.adapter as any).basePath;
            const text = `${basePath}/${tree.focusedItem.file.path}`;
            navigator.clipboard.writeText(text);
            this.notify(`Yanked: ${text}`);
          }
          break;
        case 'g':
          tree.containerEl.scrollTo({ top: 0 });
          tree.setFocusedItem(tree.infinityScroll.rootEl.vChildren._children[0]);
          break;
        case 'G':
          tree.containerEl.scrollTo({ top: tree.containerEl.scrollHeight });
          tree.setFocusedItem(tree.infinityScroll.rootEl.vChildren._children.at(-1));
          break;
        case 'q':
          if (pane.closest('.mod-left-split')) {
            (this.app as any).commands.executeCommandById('app:toggle-left-sidebar');
          } else if (pane.closest('.mod-right-split')) {
            (this.app as any).commands.executeCommandById('app:toggle-right-sidebar');
          } else {
            (this.app as any).commands.executeCommandById('workspace:close');
          }
          break;
        case 'S':
          (
            pane.querySelector('.nav-action-button[aria-label*="Change sort order"]') as HTMLElement
          )?.click();
          break;
        case '/':
          if (view.search) {
            if (view.search.isShowing) {
              view.search.searchComponent.inputEl.focus();
            } else {
              view.search.show();
            }
          }
          break;
        case '{':
          (
            pane.querySelector('.nav-action-button[aria-label="Collapse all"]') as HTMLElement
          )?.click();
          break;
        case '}':
          (
            pane.querySelector('.nav-action-button[aria-label="Expand all"]') as HTMLElement
          )?.click();
          break;
      }
    } else if (type === 'empty') { // empty view
      const commands: { [key: string]: string } = {
        e: 'file-explorer:new-file',
        f: 'obsidian-another-quick-switcher:search-command_recommended-search',
        g: 'omnisearch:show-modal',
        r: 'obsidian-another-quick-switcher:search-command_recent-search',
        q: 'obsidian-custom-commands:close',
      };
      if (commands[e.key]) {
        e.preventDefault();
        (this.app as any).commands.executeCommandById(commands[e.key]);
      }
    } else if (type === 'canvas') { // canvas
      let command: string | undefined;
      switch (e.key) {
        case 'j':
        case 'k':
        case 'h':
        case 'l':
        case 't':
        case 'f':
        case 'z': { // navigate, create node, zoom
          if (view.canvas.selection.size === 0) {
            const node = [
              ...view.canvas.nodes.values(),
            ][0];
            view.canvas.select(node);
          }
          const map: { [key: string]: string } = {
            j: 'navigate-down',
            k: 'navigate-up',
            h: 'navigate-left',
            l: 'navigate-right',
            t: 'create-text-node',
            f: 'create-file-node',
            z: 'zoom-to-selection',
          };
          command = `advanced-canvas:${map[e.key]}`;
          break;
        }
        case 'J':
        case 'K':
        case 'H':
        case 'L': { // scroll canvas
          view.canvas.canvasEl.style.transform = view.canvas.canvasEl.style.transform.replace(
            /\(([-.0-9]+)px, ([-.0-9]+)px\)$/,
            (...x: any[]) => {
              switch (e.key) {
                case 'J':
                  x[2] = Number.parseFloat(x[2]) - 10;
                  break;
                case 'K':
                  x[2] = Number.parseFloat(x[2]) + 10;
                  break;
                case 'H':
                  x[1] = Number.parseFloat(x[1]) + 10;
                  break;
                case 'L':
                  x[1] = Number.parseFloat(x[1]) - 10;
                  break;
              }
              return `(${x[1]}px, ${x[2]}px)`;
            },
          );
          break;
        }
        case 'd': { // delete node
          view.canvas.deleteSelection();
          break;
        }
        case 'i': { // edit text node
          const node = [...view.canvas.selection][0];
          if (node)
            node.startEditing();
          break;
        }
        case '/': // open search
          (
            pane.querySelector('.nav-action-button[aria-label*="Show search filter"]') as HTMLElement
          )?.click();
          break;
      }
      if (command) {
        e.preventDefault();
        (this.app as any).commands.executeCommandById(command);
      }
    } else if (
      (type === 'markdown' && view.getMode() === 'preview')
      || ['pdf', 'kanban', 'bases'].includes(type)
    ) { // markdown preview, pdf, kanban, bases
      let v: HTMLElement | undefined | null;
      switch (type) {
        case 'markdown':
          v = view.previewMode.renderer.previewEl;
          break;
        case 'pdf':
          v = view.viewer.child.pdfViewer.pdfViewer.container;
          break;
        case 'kanban':
          if (document.activeElement?.matches('.cm-content'))
            return;
          v = pane.querySelector('.kanban-plugin__scroll-container');
          break;
        case 'bases':
          v = pane.querySelector('.bases-view');
          break;
      }
      let top: number | undefined, left: number | undefined, command: string | undefined, event: KeyboardEvent | undefined;
      switch (e.key) {
        case 'j':
          top = 5;
          break;
        case 'k':
          top = -5;
          break;
        case 'd':
          top = 200;
          break;
        case 'u':
          top = -200;
          break;
        case 'f':
          command = 'mrj-jump-to-link:activate-jump-to-link';
          break;
        case 'g':
          top = -v!.scrollTop;
          break;
        case 'G':
          top = v!.scrollHeight;
          break;
        case 'h':
          left = -15;
          break;
        case 'H':
          left = -v!.scrollWidth;
          break;
        case 'l':
          left = 15;
          break;
        case 'L':
          left = v!.scrollWidth;
          break;
        case 'q':
        case 'i': // enter edit mode
          if (type === 'markdown') {
            command = 'markdown:toggle-preview';
          } else if (type === 'kanban') {
            command = 'obsidian-kanban:toggle-kanban-view';
          }
          break;
        case '[': // back in history
          command = 'app:go-back';
          break;
        case ']': // forward in history
          command = 'app:go-forward';
          break;
        case '/': // open search
          command = 'editor:open-search';
          break;
        case '+': // zoom in in pdf
          if (type === 'pdf')
            (view.viewer.child.pdfViewer.toolbar.zoomInEl as HTMLElement).click();
          break;
        case '-': // zoom out in pdf
          if (type === 'pdf')
            (view.viewer.child.pdfViewer.toolbar.zoomOutEl as HTMLElement).click();
          break;
      }
      if (top) {
        e.preventDefault();
        v?.scrollBy({ top });
      } else if (left) {
        e.preventDefault();
        v?.scrollBy({ left });
      } else if (command) {
        e.preventDefault();
        (this.app as any).commands.executeCommandById(command);
      } else if (event) {
        e.preventDefault();
        v?.dispatchEvent(event);
      }
    }
  }
}

import { useEditor, useEditorState, EditorContent, Editor, Mark } from "@tiptap/react";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { BubbleMenu } from "@tiptap/react/menus";
import StarterKit from "@tiptap/starter-kit";
import { Placeholder } from "@tiptap/extensions";
import { TableKit } from "@tiptap/extension-table";
import { MarkdownTablePaste } from "../lib/markdownPaste";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { SlashCommand, makeSlashSuggestion } from "../lib/slash";
import { cn } from "../lib/cn";
import { useLingui } from "@lingui/react/macro";

type Props = {
  initialHTML: string;
  onChange: (html: string) => void;
  placeholder?: string;
  editable?: boolean;
};

const Highlight = Mark.create({
  name: "highlight",
  parseHTML: () => [{ tag: "mark" }],
  renderHTML: () => ["mark", 0],
});

function editorOptions(content: string, placeholder: () => string, canvas = false) {
  return {
    extensions: [
      // Links can navigate the app WebView. TrailingNode saves an edit nobody made.
      StarterKit.configure({ heading: { levels: [1, 2, 3, 4] }, link: false, underline: canvas ? {} : false, trailingNode: false }),
      TableKit,
      MarkdownTablePaste,
      // TaskItem adds data-type to saved HTML, but not to its live node view.
      ...(canvas ? [Highlight, TaskList, TaskItem.configure({ nested: true, HTMLAttributes: { "data-type": "taskItem" } })] : []),
      Placeholder.configure({
        placeholder,
        emptyNodeClass: "before:content-[attr(data-placeholder)] before:text-[var(--color-text-muted)] before:float-left before:h-0 before:pointer-events-none",
      }),
      SlashCommand.configure({ suggestion: makeSlashSuggestion() }),
    ],
    content,
    editorProps: { attributes: { class: "prose-note focus:outline-none" } },
  };
}

export function NoteEditor({
  initialHTML,
  onChange,
  placeholder,
  editable = true,
}: Props) {
  const { t } = useLingui();
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const placeholderRef = useRef("");
  placeholderRef.current = placeholder ?? t`Write your notes here…`;

  const editor = useEditor({
    ...editorOptions(initialHTML || "", () => placeholderRef.current),
    editable,
    onUpdate: ({ editor }) => {
      onChangeRef.current(editor.getHTML());
    },
  });

  // Toggle editability live (e.g. when the active workspace role changes to/from
  // read-only viewer).
  useEffect(() => {
    if (editor && editor.isEditable !== editable) editor.setEditable(editable, false);
  }, [editor, editable]);

  // Re-sync content if the note id changes (parent passes a new initialHTML).
  useEffect(() => {
    if (!editor) return;
    const current = editor.getHTML();
    if ((initialHTML || "") !== current) {
      editor.commands.setContent(initialHTML || "", { emitUpdate: false });
    }
  }, [editor, initialHTML]);

  if (!editor) return null;

  return <><EditorToolbar editor={editor} /><EditorContent editor={editor} /></>;
}

// Retain each visited box's editor state but mount only the active view.
export type MountedCanvasEditor = { id: string; editor: Editor };

export function CanvasTextEditor({ id, cache, initialHTML, onChange, focusAt, onEditorChange }: {
  id: string;
  cache: RefObject<Map<string, Editor>>;
  initialHTML: string;
  onChange: (html: string) => void;
  focusAt: { x: number; y: number } | "start";
  onEditorChange: (editor: MountedCanvasEditor | null) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const content = useRef(initialHTML);
  const changed = useRef(onChange);
  changed.current = onChange;
  useEffect(() => {
    if (!host.current) return;
    const instance = cache.current.get(id) ?? new Editor({ ...editorOptions(content.current, () => "", true), element: null });
    cache.current.set(id, instance);
    const update = () => changed.current(instance.getHTML());
    instance.on("update", update);
    instance.mount(host.current);
    setEditor(instance);
    onEditorChange({ id, editor: instance });
    return () => {
      onEditorChange(null);
      instance.off("update", update);
      instance.unmount();
    };
  }, [cache, id, onEditorChange]);
  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const pos = focusAt === "start" ? undefined : editor.view.posAtCoords({ left: focusAt.x, top: focusAt.y })?.pos;
    editor.commands.focus(pos ?? "start", { scrollIntoView: false });
  }, [editor, focusAt]);
  // EditorContent supplies the React portal used by the slash suggestions.
  return <><div ref={host} />{editor && <EditorContent editor={editor} />}</>;
}

function EditorToolbar({ editor }: { editor: Editor }) {
  return <BubbleMenu editor={editor} options={BUBBLE_OPTIONS} shouldShow={showBubble} className="z-50">
    <div className="bubble-menu flex items-center gap-0.5 p-1 rounded-md bg-[var(--color-surface)] border border-[var(--color-line)] shadow-md text-[var(--color-text)]">
      <FormattingButtons editor={editor} />
    </div>
  </BubbleMenu>;
}

export function CanvasFormattingBar({ editor }: { editor: Editor | null }) {
  const { t } = useLingui();
  return <div role="group" aria-label={t`Text formatting`}
    className="flex shrink-0 min-w-0 items-center gap-0.5 overflow-x-auto border-b border-[var(--color-line)] px-3 py-1">
    <FormattingButtons editor={editor} canvas />
  </div>;
}

function FormattingButtons({ editor, canvas = false }: { editor: Editor | null; canvas?: boolean }) {
  const { t } = useLingui();
  return <>
    <FormatButton editor={editor} action="bold" label="B" name={t`Bold`} className="font-bold" />
    <FormatButton editor={editor} action="italic" label="I" name={t`Italic`} className="italic" />
    {canvas && <FormatButton editor={editor} action="underline" label="U" name={t`Underline`} className="underline" />}
    <FormatButton editor={editor} action="strike" label="S" name={t`Strikethrough`} className="line-through" />
    {canvas && <FormatButton editor={editor} action="highlight" label="▰" name={t`Highlight`} />}
    <FormatButton editor={editor} action="code" label="</>" name={t`Inline code`} className="font-mono text-xs" />
    <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-[var(--color-line)]" />
    <FormatButton editor={editor} action="heading1" label="H1" name={t`Heading 1`} />
    <FormatButton editor={editor} action="heading2" label="H2" name={t`Heading 2`} />
    <FormatButton editor={editor} action="bulletList" label="•" name={t`Bullet list`} />
    <FormatButton editor={editor} action="orderedList" label="1." name={t`Numbered list`} />
    {canvas && <FormatButton editor={editor} action="taskList" label="☑" name={t`Task list`} />}
  </>;
}

// Module-level so a re-render doesn't hand BubbleMenu new values, which it
// answers with a transaction.
const BUBBLE_OPTIONS = { placement: "top", offset: 8 } as const;
const showBubble = ({ editor, from, to }: { editor: Editor; from: number; to: number }) =>
  from !== to && !editor.isActive("horizontalRule");

type Action = "bold" | "italic" | "strike" | "code" | "heading1" | "heading2" | "bulletList" | "orderedList" | "underline" | "highlight" | "taskList";

function FormatButton({
  editor,
  action,
  label,
  name,
  className,
}: {
  editor: Editor | null;
  action: Action;
  label: string;
  name: string;
  className?: string;
}) {
  const isActive = useEditorState({
    editor,
    selector: ({ editor }) => !!editor && isActionActive(editor, action),
  });

  function onClick() {
    if (!editor || editor.isDestroyed) return;
    const c = editor.chain().focus(undefined, { scrollIntoView: false });
    switch (action) {
      case "bold": c.toggleBold().run(); break;
      case "italic": c.toggleItalic().run(); break;
      case "strike": c.toggleStrike().run(); break;
      case "code": c.toggleCode().run(); break;
      case "heading1": c.toggleHeading({ level: 1 }).run(); break;
      case "heading2": c.toggleHeading({ level: 2 }).run(); break;
      case "bulletList": c.toggleBulletList().run(); break;
      case "orderedList": c.toggleOrderedList().run(); break;
      case "underline": c.toggleUnderline().run(); break;
      case "highlight": c.toggleMark("highlight").run(); break;
      case "taskList": c.toggleTaskList().run(); break;
    }
  }

  return (
    <button
      type="button"
      aria-label={name}
      title={name}
      aria-pressed={!!isActive}
      disabled={!editor}
      onMouseDown={(event) => { if (event.button === 0) event.preventDefault(); }}
      onClick={onClick}
      className={cn(
        "shrink-0 px-2 py-1 rounded text-sm min-w-[28px] disabled:opacity-40 disabled:hover:bg-transparent",
        isActive
          ? "bg-[var(--color-pill-hover)] text-[var(--color-text)]"
          : "text-[var(--color-text-muted)] hover:bg-[var(--color-pill-hover)]",
        className
      )}
    >
      {label}
    </button>
  );
}

function isActionActive(editor: Editor, action: Action): boolean {
  switch (action) {
    case "bold": return editor.isActive("bold");
    case "italic": return editor.isActive("italic");
    case "strike": return editor.isActive("strike");
    case "code": return editor.isActive("code");
    case "heading1": return editor.isActive("heading", { level: 1 });
    case "heading2": return editor.isActive("heading", { level: 2 });
    case "bulletList": return editor.isActive("bulletList");
    case "orderedList": return editor.isActive("orderedList");
    case "underline": return editor.isActive("underline");
    case "highlight": return editor.isActive("highlight");
    case "taskList": return editor.isActive("taskList");
  }
}

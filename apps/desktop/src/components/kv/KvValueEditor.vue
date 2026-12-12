<script lang="ts">
import { EditorView } from "@codemirror/view";

const kvValueEditorLayoutTheme = EditorView.theme({
  "&": { height: "100%", fontSize: "var(--dbx-editor-font-size, 13px)" },
  ".cm-scroller": { fontFamily: "var(--dbx-editor-font-family, ui-monospace)", overflow: "auto" },
  ".cm-content": { minHeight: "13rem", fontFamily: "var(--dbx-editor-font-family, ui-monospace)" },
  "&.cm-focused": { outline: "none" },
});
</script>

<script setup lang="ts">
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { basicSetup } from "codemirror";
import { json } from "@codemirror/lang-json";
import { sql } from "@codemirror/lang-sql";
import { yaml } from "@codemirror/lang-yaml";
import { xml } from "@codemirror/lang-xml";
import { StreamLanguage } from "@codemirror/language";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { nginx } from "@codemirror/legacy-modes/mode/nginx";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useTheme } from "@/composables/useTheme";
import { resolveEditorThemeColors } from "@/lib/editor/editorThemeSettings";
import { editorThemeAppearanceFor, loadEditorTheme } from "@/lib/editor/editorThemes";
import type { KvValueFormat } from "@/lib/kv/kvValueFormat";
import { useSettingsStore } from "@/stores/settingsStore";

const props = withDefaults(
  defineProps<{
    modelValue: string;
    format?: KvValueFormat;
    readOnly?: boolean;
  }>(),
  {
    format: "text",
    readOnly: false,
  },
);

const emit = defineEmits<{ "update:modelValue": [value: string] }>();
const host = ref<HTMLElement>();
const settingsStore = useSettingsStore();
const { isDark, themePalette, activeCustomUiColors } = useTheme();
const themeCompartment = new Compartment();
const languageCompartment = new Compartment();
const readOnlyCompartment = new Compartment();
const wordWrapCompartment = new Compartment();
let view: EditorView | null = null;
let mountGeneration = 0;
let themeRevision = 0;

function languageExtension(format: KvValueFormat) {
  if (format === "json") return json();
  if (format === "yaml" || format === "kubernetes") return yaml();
  if (format === "xml") return xml();
  if (format === "sql") return sql();
  if (format === "properties") return StreamLanguage.define(properties);
  if (format === "shell") return StreamLanguage.define(shell);
  if (format === "dockerfile") return StreamLanguage.define(dockerFile);
  if (format === "nginx") return StreamLanguage.define(nginx);
  return [];
}

function readOnlyExtensions(readOnly: boolean) {
  return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];
}

function wordWrapExtension(wordWrap = settingsStore.editorSettings.wordWrap) {
  return wordWrap ? EditorView.lineWrapping : [];
}

async function resolveThemeExtension(): Promise<Extension | null> {
  const settings = settingsStore.editorSettings;
  const appAppearance = editorThemeAppearanceFor(isDark.value ? "dark" : "light", themePalette.value, themePalette.value === "custom" ? activeCustomUiColors.value : undefined);
  try {
    return await loadEditorTheme(settings.theme, appAppearance, resolveEditorThemeColors(settings), themePalette.value);
  } catch {
    return null;
  }
}

async function applyTheme(): Promise<void> {
  const revision = ++themeRevision;
  const target = view;
  if (!target) return;
  const extension = await resolveThemeExtension();
  if (!extension || view !== target || revision !== themeRevision) return;
  target.dispatch({ effects: themeCompartment.reconfigure(extension) });
}

async function mountEditor(): Promise<void> {
  const target = host.value;
  if (!target) return;
  const generation = ++mountGeneration;
  const revision = ++themeRevision;
  const theme = await resolveThemeExtension();
  if (generation !== mountGeneration || host.value !== target || view) return;
  view = new EditorView({
    parent: target,
    state: EditorState.create({
      doc: props.modelValue,
      extensions: [
        basicSetup,
        themeCompartment.of(theme ?? []),
        languageCompartment.of(languageExtension(props.format)),
        readOnlyCompartment.of(readOnlyExtensions(props.readOnly)),
        wordWrapCompartment.of(wordWrapExtension()),
        kvValueEditorLayoutTheme,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) emit("update:modelValue", update.state.doc.toString());
        }),
      ],
    }),
  });
  if (revision !== themeRevision) void applyTheme();
}

onMounted(() => {
  void mountEditor();
});

watch(
  () => props.modelValue,
  (value) => {
    if (!view || view.state.doc.toString() === value) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  },
);

watch(
  () => props.format,
  (format) => view?.dispatch({ effects: languageCompartment.reconfigure(languageExtension(format)) }),
);

watch(
  () => props.readOnly,
  (readOnly) => view?.dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtensions(readOnly)) }),
);

watch(
  () => settingsStore.editorSettings.wordWrap,
  (wordWrap) => view?.dispatch({ effects: wordWrapCompartment.reconfigure(wordWrapExtension(wordWrap)) }),
);

watch(
  () => [isDark.value, themePalette.value, activeCustomUiColors.value, settingsStore.editorSettings.theme, settingsStore.editorSettings.activeCustomThemeId, settingsStore.editorSettings.customThemeColors, settingsStore.editorSettings.customThemes],
  () => {
    void applyTheme();
  },
  { deep: true },
);

onBeforeUnmount(() => {
  mountGeneration += 1;
  themeRevision += 1;
  view?.destroy();
  view = null;
});
</script>

<template>
  <div ref="host" class="min-h-52 overflow-hidden rounded-md border border-input bg-background" />
</template>

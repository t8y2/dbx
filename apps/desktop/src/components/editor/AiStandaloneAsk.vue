<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { aiCancelStream, aiStream, type AiMessage } from "@/lib/backend/api";
import { isCliProvider, resolveAiOutputTokens } from "@/lib/ai/aiConfigCandidates";
import { uuid } from "@/lib/common/utils";
import type { AiConfig } from "@/types/ai";

// This dialog has no binding, previous conversation, editor, or Agent tools.
// Keep it separate from unresolved connections, which still require rebinding.
const props = defineProps<{ config: AiConfig }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const input = ref("");
const history = ref<AiMessage[]>([]);
const transcript = ref<HTMLElement>();
const session = ref("");
const answer = ref("");
const failure = ref("");
const config = props.config;
const allowed = !isCliProvider(config.provider) && !config.provider.endsWith("-cli");

function stop() {
  const id = session.value;
  if (!id) return;
  session.value = "";
  answer.value = "";
  void aiCancelStream(id).catch(() => {});
}
onBeforeUnmount(stop);

function scrollToReply() {
  void nextTick(() => {
    if (transcript.value) transcript.value.scrollTop = transcript.value.scrollHeight;
  });
}

async function ask() {
  const prompt = input.value.trim();
  if (session.value || !allowed || !prompt) return;
  const id = uuid();
  session.value = id;
  answer.value = "";
  failure.value = "";
  const messages: AiMessage[] = [...history.value, { role: "user", content: prompt }];
  let done = false;
  let error = false;
  try {
    await aiStream(
      id,
      {
        config,
        messages,
        systemPrompt: "Answer general SQL and database design questions in the user's language. No database, schema, editor context, or tools are connected. Never claim to run SQL or inspect data.",
        maxTokens: resolveAiOutputTokens(config, "general"),
        taskContract: { action: "general", mode: "ask", userRequest: prompt },
      },
      (chunk) => {
        if (session.value !== id || chunk.session_id !== id) return;
        if (chunk.error) error = true;
        if (chunk.done) done = true;
        if (chunk.delta) {
          answer.value += chunk.delta;
          scrollToReply();
        }
      },
    );
    if (session.value !== id) return;
    if (error || !done || !answer.value.trim()) {
      failure.value = t("ai.requestFailed");
      return;
    }
    history.value = [...messages, { role: "assistant", content: answer.value }];
    input.value = "";
    scrollToReply();
  } catch {
    if (session.value === id) failure.value = t("ai.requestFailed");
  } finally {
    if (session.value === id) {
      session.value = "";
      answer.value = "";
    }
  }
}
</script>

<template>
  <Dialog :open="true" @update:open="(open) => !open && emit('close')">
    <DialogContent class="sm:max-w-2xl" @interact-outside.prevent>
      <DialogHeader>
        <DialogTitle>{{ t("ai.askStandalone") }} · {{ config.model }}</DialogTitle>
        <DialogDescription>{{ t("ai.askStandaloneHint") }}</DialogDescription>
      </DialogHeader>
      <div ref="transcript" class="min-h-24 max-h-[45vh] space-y-2 overflow-y-auto text-sm" role="log">
        <div v-for="(item, index) in history" :key="index" class="select-text whitespace-pre-wrap break-words rounded p-2" :class="item.role === 'user' ? 'bg-muted' : ''">{{ item.content }}</div>
        <div v-if="session" class="select-text whitespace-pre-wrap break-words p-2">{{ answer || "…" }}</div>
        <div v-if="failure" role="alert" class="text-destructive">{{ failure }}</div>
      </div>
      <textarea
        v-model="input"
        rows="3"
        :placeholder="t('ai.placeholders.general')"
        :aria-label="t('ai.askStandalone')"
        :disabled="!!session || !allowed"
        class="w-full resize-y rounded-md border bg-background p-2 text-sm"
        @keydown.ctrl.enter.prevent.stop="ask"
        @keydown.meta.enter.prevent.stop="ask"
      />
      <DialogFooter>
        <Button v-if="session" variant="outline" @click="stop">{{ t("ai.stopGenerating") }}</Button>
        <Button v-else :disabled="!allowed || !input.trim()" @click="ask">{{ t("ai.modes.ask") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

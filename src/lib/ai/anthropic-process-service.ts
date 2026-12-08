import { AIProcessService, ProcessData, AIConversationMessage, AIImageInput, AIProcessContext } from "./types";
import { SYSTEM_PROMPT } from "./groq-process-service";
import { anthropicImage, callAnthropicWithUsage } from "./anthropic-client";
import { buildFlowchartResponseSchema } from "./flowchart-schema";
import { buildProcessUserPayload, formatConversationHistory, runValidatedWithRepair } from "./pipeline";

export class AnthropicAIProcessService implements AIProcessService {
  async sendMessage(_id: string, message: string, currentProcess: ProcessData, history: AIConversationMessage[] = [], images: AIImageInput[] = [], context?: AIProcessContext) {
    const content = [{ type: "text", text: buildProcessUserPayload(message, currentProcess, context) }, ...images.map(image => anthropicImage(image.dataUrl))];
    const baseMessages = [
      ...formatConversationHistory(history),
      { role: "user", content },
    ];
    const maxTokens = Math.min(16000, Math.max(4000,
      1800 + currentProcess.nodes.length * 180 + currentProcess.edges.length * 50,
      4000 + Math.ceil(message.length * 1.1), images.length ? 12000 : 0));
    const deadline = AbortSignal.timeout(270_000);
    const schema = buildFlowchartResponseSchema({
      includeGraphOps: currentProcess.nodes.length > 0 && !context?.isStarterStub,
      includeVisualTranscription: images.length > 0,
    });

    return runValidatedWithRepair(
      async (repair) => {
        const messages = repair
          ? [...baseMessages, { role: "assistant", content: repair.previousText.slice(0, 12000) }, { role: "user", content: repair.repairPrompt }]
          : baseMessages;
        return callAnthropicWithUsage(SYSTEM_PROMPT, messages, maxTokens, deadline, schema);
      },
      currentProcess,
      "Claude",
      "Unable to arrange the generated flowchart. Your saved diagram has not changed.",
      "Claude returned an invalid flowchart. Your saved diagram has not changed. Please rephrase the request.",
      { userMessage: message, history, isStarterStub: context?.isStarterStub, hasImages: images.length > 0 }
    );
  }
}

// ブラウザから Gemini を呼ぶ（CR-02 手順4）。src/lib/llm/gemini.ts と同じ指示・JSON・上限。
// キーは SDK が HTTP ヘッダ（x-goog-api-key）で送る。失敗時は元のエラーを捨て、状態コードだけ残す
// モデルは固定しない。新しいキーでは古いモデルが使えなくなるため、共通部品（./gemini-model）の
// 候補を上から試し、使えなければ次の候補へ回す（時間の上限も部品が持つ：1回10秒・10秒・20秒、全体30秒）
import { LlmCallError, statusOf } from "@/lib/llm/errors";
import type { GenerateJson } from "@/lib/llm/types";
import { GeminiCallError, callGeminiWithFallback, fetchAvailableModels } from "./gemini-model";

/** テストで偽の SDK に差し替えるための最小の形 */
export type GeminiSdk = {
  GoogleGenAI: new (options: { apiKey: string; httpOptions: { retryOptions: { attempts: number } } }) => {
    models: {
      generateContent(params: {
        model: string;
        contents: string;
        config: {
          systemInstruction: string;
          responseMimeType: string;
          responseSchema: unknown;
          maxOutputTokens: number;
          abortSignal: AbortSignal;
        };
      }): Promise<{
        text?: string;
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      }>;
    };
  };
};

/** テストで一覧の取得（通信）を差し替えるための形。null＝取れない（候補を絞らない） */
export type ListModels = (apiKey: string) => Promise<Set<string> | null>;

/**
 * モデルが切り替わっても答えの形が崩れないよう、JSON の形を API 側で縛る（src/lib/analysis/schema.ts と同じ項目・件数）。
 * 別名（-latest）は予告なく新しいモデルへ切り替わるため。中身の検証は今までどおり analysisResultSchema で行う
 */
export const ANALYSIS_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    summary: { type: "STRING" },
    highlights: { type: "ARRAY", items: { type: "STRING" }, minItems: 3, maxItems: 3 },
    concerns: { type: "ARRAY", items: { type: "STRING" }, minItems: 2, maxItems: 2 },
    actions: {
      type: "ARRAY",
      minItems: 1,
      items: {
        type: "OBJECT",
        properties: {
          priority: { type: "STRING", enum: ["high", "medium", "low"] },
          action: { type: "STRING" },
        },
        required: ["priority", "action"],
      },
    },
  },
  required: ["summary", "highlights", "concerns", "actions"],
} as const;

/**
 * 失敗の原因を日本語で持つ LlmCallError。
 * generateAnalysis は状態コードしか返さないため、画面は lastFailureMessage() から原因別の案内を読む
 */
export class DemoGeminiCallError extends LlmCallError {
  readonly userMessage: string;
  constructor(status: number | null, userMessage: string) {
    super(status);
    this.userMessage = userMessage;
  }
}

/** 呼び出し＋最後の失敗の案内（なければ null） */
export type BrowserGenerate = GenerateJson & { lastFailureMessage: () => string | null };

/** 初回の「分析を生成」を押した時に読み込む（最初の表示を重くしない） */
const loadRealSdk = (): Promise<GeminiSdk> => import("@google/genai") as unknown as Promise<GeminiSdk>;

/**
 * このキーで一覧に載っているモデル（画面を開いている間だけ覚える）。
 * 一覧の取得は1往復増えるため、同じキーでは1回だけにする。
 * キーはメモリにだけ置き、保存・送信はしない（再読み込みで消える）。
 */
let availableModelsCache: { apiKey: string; models: Promise<Set<string> | null> } | null = null;

/** 覚えた一覧をキーごと消す。「キーを消す」を押した時に呼ぶ（キーがメモリに残らないようにするため） */
export function clearAvailableModelsCache(): void {
  availableModelsCache = null;
}

const listModelsCached: ListModels = (apiKey) => {
  if (availableModelsCache?.apiKey !== apiKey) {
    const models = fetchAvailableModels(apiKey).then((result) => {
      // 取れなかった時は覚えない（一時的な失敗のことがあるため、次の生成で取り直す）
      if (result === null && availableModelsCache?.models === models) availableModelsCache = null;
      return result;
    });
    availableModelsCache = { apiKey, models };
  }
  return availableModelsCache.models;
};

export function createBrowserGenerate(
  apiKey: string,
  loadSdk: () => Promise<GeminiSdk> = loadRealSdk,
  listModels: ListModels = listModelsCached,
): BrowserGenerate {
  let lastFailure: string | null = null;

  const generate = async (request: Parameters<GenerateJson>[0]) => {
    lastFailure = null;
    try {
      const { GoogleGenAI } = await loadSdk();
      // SDK の自動再試行は止める（attempts 1＝再試行なし）。候補の切り替えと時間の上限は部品が受け持つ
      const ai = new GoogleGenAI({ apiKey, httpOptions: { retryOptions: { attempts: 1 } } });
      const { result, model } = await callGeminiWithFallback(
        async (candidate, signal) => {
          const response = await ai.models.generateContent({
            model: candidate,
            contents: request.user,
            config: {
              systemInstruction: request.system,
              responseMimeType: "application/json",
              responseSchema: ANALYSIS_RESPONSE_SCHEMA,
              maxOutputTokens: 4096,
              abortSignal: signal,
            },
          });
          // 応答が空・JSON で読めない時は、次の候補へ回す（別名の切り替わり先が形を崩すことがあるため）。
          // 型（件数など）の検証と再試行は、今までどおり generateAnalysis が行う
          const text = response.text;
          if (typeof text !== "string" || text === "") throw new GeminiCallError("bad_response");
          try {
            JSON.parse(text);
          } catch {
            throw new GeminiCallError("bad_response");
          }
          return { text, usageMetadata: response.usageMetadata };
        },
        { availableModels: await listModels(apiKey) },
      );
      return {
        text: result.text,
        usage: {
          inputTokens: result.usageMetadata?.promptTokenCount ?? 0,
          outputTokens: result.usageMetadata?.candidatesTokenCount ?? 0,
        },
        provider: "gemini" as const,
        model,
      };
    } catch (error) {
      // 元のエラーはキーや URL を含むことがある。状態コードと固定の案内文だけ残して作り直す（console にも出さない）
      if (error instanceof GeminiCallError) {
        lastFailure = error.userMessage;
        throw new DemoGeminiCallError(error.status, error.userMessage);
      }
      if (error instanceof LlmCallError) throw error;
      throw new LlmCallError(statusOf(error));
    }
  };

  return Object.assign(generate, { lastFailureMessage: () => lastFailure });
}

import { invokeClaudeJSON } from "../llm/claude";
import type { CarouselSlidePlan, CarouselSlideKind } from "./carouselPlan";
import type { ScheduledTheme } from "./themes";

const LINE_URL = "https://lin.ee/OFlfdeH";
export const CLINIC_INFO_BLOCK = "いしだ皮フ科・美容皮膚科\n東大宮駅東口 徒歩1分\n美容診療：水曜・祝日・特別診療日／予約制";
export const BOOKING_BLOCK = `ご予約・ご相談はプロフィールの公式LINEから承っています。\n${LINE_URL}\n※DMでは個別の診療相談・予約を承っていません。`;
const BANNED_PATTERNS = [
  "必ず", "絶対", "完治", "治る", "最安", "No\\.1", "ナンバーワン", "症例写真", "ビフォー", "アフター",
  "最短", "永久", "劇的", "保証", "限定価格", "診察室", "院内写真",
  "地域最安", "絶対お得", "一瞬で", "放置すると手遅れ", "人気No", "効果人気",
];
/** Stock AI-cliche phrases the grounded prompt should never fall back to when the source text runs out. */
export const AI_CLICHE_PATTERNS = [
  "人それぞれ", "肌の状態は人によって", "選択肢を検討しましょう", "自分に合った方法を見つけ", "焦らず向き合",
];

export class MedicalAdvertisingCopyError extends Error {
  constructor(readonly matchedPatterns: string[]) {
    super(`医療広告ルールに抵触する可能性がある表現を検出しました: ${matchedPatterns.join(", ")}`);
    this.name = "MedicalAdvertisingCopyError";
  }
}

export type GeneratedDraft = {
  primarySubject: string;
  topic: string;
  treatmentTheme: string;
  eyebrow: string;
  headline: string;
  subheadline: string;
  caption: string;
  hashtags: string[];
  imageSearchQuery: string;
  complianceNotes: string;
};

/** Instagram caps hashtags at 5 per post (caption + comments combined) since 2025-12-18. */
export const MAX_HASHTAGS = 5;
/** Always-included tags; the rest of the 5 slots go to topic-specific tags from the model. */
export const FIXED_HASHTAGS = ["#埼玉", "#大宮", "#美容皮膚科"];

/** Normalize tags, put the fixed tags first, dedupe, and cut to Instagram's 5-tag limit. */
export function buildHashtags(tags: string[]): string[] {
  return Array.from(new Set(
    FIXED_HASHTAGS.concat(tags.map(tag => tag.trim().replace(/\s+/g, "")).filter(Boolean).map(tag => (tag.startsWith("#") ? tag : `#${tag}`)))
  )).slice(0, MAX_HASHTAGS);
}

/** Caption rule shared by carousel and reel prompts: search keywords go in the body text, not in extra hashtags. */
export const SEARCH_KEYWORD_INSTRUCTION = `- ハッシュタグはInstagramの制限で1投稿5個までです。「#埼玉」「#大宮」「#美容皮膚科」は自動で付けるので、hashtagsにはちょうど2個だけ、1個目にテーマの施術名（例: #ハイフ）、2個目にそのテーマのその他のキーワード1つ（悩み名など。例: #たるみ）を入れる。地域名・クリニック名・「皮膚科」を含むハッシュタグは作らない。
- Instagramは本文の文字も検索対象です。captionの最初の2〜3行に「東大宮」または「大宮」と、テーマの施術名・悩み名を、自然な文章の中で1回ずつ入れる（例:「東大宮のいしだ皮フ科では、〇〇の相談を…」）。同じ言葉の繰り返しや、単語の羅列はしない。`;

export function assertNoBannedPatterns(combinedText: string) {
  const matched = BANNED_PATTERNS.filter(pattern => new RegExp(pattern, "i").test(combinedText));
  if (matched.length > 0) throw new MedicalAdvertisingCopyError(matched);
}

/** Same compliance/length checks the generator applies, exposed for staff-edited text (scripts/regenerate-slide.ts). */
export function validateSlideText(title: string, body: string): void {
  if (!title.trim() || !body.trim()) throw new Error("タイトル・本文を空にはできません。");
  if (title.length > 42) throw new Error("タイトルは42文字以内にしてください。");
  if (body.length > 100) throw new Error("本文は100文字以内にしてください。");
  assertNoBannedPatterns(`${title} ${body}`);
}

const DRAFT_SCHEMA = {
  type: "object",
  properties: {
    primarySubject: { type: "string", description: "12文字以内。単一の悩み・治療名だけ。" },
    topic: { type: "string" },
    treatmentTheme: { type: "string", description: "18文字以内。primarySubjectと同じ一主題。" },
    headline: { type: "string", description: "15〜26文字。読める日本語。" },
    subheadline: { type: "string" },
    caption: { type: "string" },
    hashtags: { type: "array", items: { type: "string" } },
    imageSearchQuery: { type: "string", description: "表紙のAI画像生成に渡す被写体の英語の短い説明（美しく上品な日本人女性、年齢層、表情、テーマとの関連性を含む）" },
    complianceNotes: { type: "string" },
  },
  required: ["primarySubject", "topic", "treatmentTheme", "headline", "subheadline", "caption", "hashtags", "imageSearchQuery", "complianceNotes"],
} as const;

function imageSubjectInstruction(theme: ScheduledTheme): string {
  // Persona C = men 20-39 (per the strategy doc's persona table) — the cover
  // photo's subject should match, not default to a woman for every article.
  return theme.persona === "C"
    ? `必ず"handsome, well-groomed Japanese man"を含め、テーマに合う年齢層・表情も加えてください（例: "handsome, well-groomed Japanese man in his late 20s, calm confident expression"）。`
    : `必ず"beautiful, elegant Japanese woman"を含め、テーマに合う年齢層・表情も加えてください（例: "beautiful, elegant Japanese woman in her 30s, calm confident expression, radiant skin"）。`;
}

function coverInstruction(theme: ScheduledTheme): string {
  if (theme.coverStyle === "narrative") {
    return `この記事は読み物型です。headlineは雑誌の見出しのように短く言い切る名詞句にしてください（15〜26文字）。答えや理由の説明を一切含めないでください——表紙は「これについて知っておくべきことがある」と示すだけで、答えは2枚目以降で示します。
- 禁止: 「〜ではありません」「〜が異なります」「〜です／ます」で終わる説明文・結論文（一度読めば内容が分かってしまい、説明くさく読める）。
- 良い例（名詞句で言い切る）: 「毛穴の黒ずみと凹みの治療の違い」「シミ取り後、2週間で完成しない理由」「顔の茶色いシミ、レーザーが効くタイプ」
- 疑問形にする場合も、短く直接的に（例:「その毛穴、詰まり？凹み？」）。
- 「実は」「知らないと損」「していませんか」ばかりを繰り返さない。
subheadlineは空文字列（""）にしてください。`;
  }
  return `この記事はお知らせ型です。headlineとsubheadlineで、日程・アクセス・予約方法など必要な情報を直接伝えてください（疑問形にする必要はありません）。`;
}

async function createPostCopyOnce(theme: ScheduledTheme, sourceText: string, extraInstruction?: string): Promise<GeneratedDraft> {
  const draft = await invokeClaudeJSON<Omit<GeneratedDraft, "eyebrow">>({
    model: "claude-sonnet-5",
    maxTokens: 8192,
    toolName: "submit_instagram_draft",
    toolDescription: "Instagramカルーセル投稿の草案を提出する",
    schema: DRAFT_SCHEMA,
    system: `あなたは埼玉県東大宮の美容皮膚科のSNS編集者です。日本の医療広告ガイドラインに配慮し、誠実で上品な投稿案を作成します。架空の診察室・院内写真、医師の顔を中心に売り込む表現、ビフォーアフター、患者体験談、誇大表現、効果保証、価格訴求、限定訴求、根拠のない比較優位（「地域最安」「絶対お得」等）、過度な恐怖や羞恥、偽の希少性は禁止です。

最重要: 文章は「AIが書いたテンプレート」に見えてはいけません。以下は必ず守ってください。
- 下に渡す「参照テキスト（公式サイトの実際の記載）」に書かれている事実だけを根拠にする。参照テキストにない効果・数値・保証を作り出さない。
- 「人それぞれです」「選択肢を検討しましょう」のような、何も言っていない一般論の締めくくりを使わない。必ず参照テキストから拾った具体的な情報（原因の名称、比較対象、回数の目安、対象者の具体例など）を書く。
- 一文一文が、その投稿でしか成立しない具体的な内容になっているか自問し、他のどんなテーマにも使い回せる文なら書き直す。
${SEARCH_KEYWORD_INSTRUCTION}
- captionは本文約10行を目安に、画像より詳しい説明を書く。「まずは相談」だけで終わらせず、対象・方法・費用・期間・制限・リスクのうち画像にない新しい情報を加える。`,
    user: `今回の投稿テーマは「${theme.subject}」（記事ID: ${theme.articleId}、対象読者: ${theme.persona}）です。${theme.request}

--- 参照テキスト（当院公式サイトの実際の記載。この内容だけを根拠にすること） ---
${sourceText}
--- 参照テキストここまで ---

primarySubjectには単一の悩み・治療・告知だけを12文字以内で記載してください。既存の投稿基準は、上品・清潔・静かな高級感です。${coverInstruction(theme)}imageSearchQueryは、表紙のAI画像生成に渡す被写体の説明を英語で作ってください。${imageSubjectInstruction(theme)}${extraInstruction ?? ""}`,
  });

  // complianceNotes is excluded here: it's an internal review memo (shown to staff
  // in the approval Issue only, never published), and Anthropic's tool use doesn't
  // strictly enforce "required" fields — the model has been observed to omit just
  // this one occasionally. Not worth failing the whole generation over; see the
  // fallback default below instead.
  const missingFields = (["primarySubject", "topic", "treatmentTheme", "headline", "subheadline", "caption", "hashtags", "imageSearchQuery"] as const)
    .filter(field => draft[field] === undefined);
  if (missingFields.length > 0) {
    throw new Error(`Claude応答に必須項目が欠けています（トークン上限で打ち切られた可能性があります）: ${missingFields.join(", ")}`);
  }
  if (draft.complianceNotes === undefined) draft.complianceNotes = "（生成時にコンプライアンスメモが取得できませんでした。内容を確認してください。）";

  // Force-empty rather than trust prompt compliance alone: narrative covers must
  // never reveal the answer (strategy doc ch.13), so discard whatever the model
  // wrote here if the theme is narrative-type.
  const subheadline = theme.coverStyle === "narrative" ? "" : draft.subheadline;

  const combined = `${draft.headline} ${subheadline} ${draft.caption} ${draft.hashtags.join(" ")}`;
  assertNoBannedPatterns(combined);

  const hashtags = buildHashtags(draft.hashtags);

  const primarySourceUrl = theme.sourceUrls[0];
  const eyebrowBase = theme.category?.label ?? "NEWS";
  const eyebrow = theme.requiresManualPhoto ? `${eyebrowBase} ・ 症例写真差し替え要` : eyebrowBase;

  return {
    ...draft,
    subheadline,
    eyebrow,
    hashtags,
    caption: `${draft.caption.trim()}\n\n${primarySourceUrl}\n\n${CLINIC_INFO_BLOCK}\n\n${BOOKING_BLOCK}`,
  };
}

function findCompoundSubject(draft: GeneratedDraft) {
  if (/(?:と|・|／|\/|&|＆|×|\+|や|または|若しくは)/.test(draft.primarySubject)) {
    return "primarySubjectに複数の対象を接続する表現";
  }
  if (/[・／/&＆×+]/.test(draft.treatmentTheme)) return "treatmentThemeに複数の悩み・治療を区切る記号";
  return null;
}

async function checkSingleSubject(draft: GeneratedDraft): Promise<string | null> {
  const deterministic = findCompoundSubject(draft);
  if (deterministic) return deterministic;

  const result = await invokeClaudeJSON<{ isSingleSubject: boolean; reason: string }>({
    maxTokens: 300,
    toolName: "submit_single_subject_check",
    toolDescription: "投稿案が単一主題かどうかの判定結果を提出する",
    schema: {
      type: "object",
      properties: { isSingleSubject: { type: "boolean" }, reason: { type: "string" } },
      required: ["isSingleSubject", "reason"],
    },
    system: "あなたは美容医療のSNS原稿を審査します。効果や適応は判断せず、文章が一つの悩み・治療・告知だけを主題としているかを判定してください。",
    user: `次の草案が複数の独立した主題を混在させていないか判定してください。\nprimarySubject: ${draft.primarySubject}\ntopic: ${draft.topic}\nheadline: ${draft.headline}`,
  });
  if (result.isSingleSubject) return null;
  return result.reason || "独立した単一主題の確認に失敗";
}

export async function createPostCopy(theme: ScheduledTheme, sourceText: string): Promise<GeneratedDraft> {
  let draft: GeneratedDraft;
  try {
    draft = await createPostCopyOnce(theme, sourceText);
  } catch (error) {
    if (!(error instanceof MedicalAdvertisingCopyError)) throw error;
    draft = await createPostCopyOnce(theme, sourceText, `\n重要: 前回の草案には禁止表現（${error.matchedPatterns.join("、")}）が含まれていました。効果を断定せず、誠実で安全な表現だけで作成してください。`);
  }

  const compoundReason = await checkSingleSubject(draft);
  if (!compoundReason) return draft;

  const retried = await createPostCopyOnce(theme, sourceText, `\n重要: 前回は「${compoundReason}」を混在させたため無効でした。必ず一主題だけで作り直してください。`);
  const retryReason = await checkSingleSubject(retried);
  if (retryReason) throw new Error(`投稿案が複数の主題を混在させています: ${retryReason}`);
  return retried;
}

export type GeneratedCarouselSlide = CarouselSlidePlan & { title: string; body: string };

const SLIDE_COPY_SCHEMA = {
  type: "object",
  properties: {
    slides: {
      type: "array",
      items: {
        type: "object",
        properties: {
          order: { type: "number" },
          title: { type: "string" },
          body: { type: "string" },
        },
        required: ["order", "title", "body"],
      },
    },
  },
  required: ["slides"],
} as const;

async function createCarouselSlideCopyOnce(
  draft: GeneratedDraft,
  plan: CarouselSlidePlan[],
  sourceText: string,
  extraInstruction?: string
): Promise<GeneratedCarouselSlide[]> {
  const result = await invokeClaudeJSON<{ slides: Array<{ order: number; title: string; body: string }> }>({
    maxTokens: 8192,
    toolName: "submit_carousel_slides",
    toolDescription: "カルーセル各ページのtitle/bodyを提出する",
    schema: SLIDE_COPY_SCHEMA,
    system: `あなたは美容皮膚科のSNS編集者です。日本の医療広告に配慮した、画像1枚ごとに一論点だけを示す短い日本語を書きます。効果保証、優位表現、価格・限定訴求、患者体験、症例、ビフォーアフター、架空の院内・施術描写を含めません。適応、痛み、回数、ダウンタイムは診察で個別に案内する表現に留めます。

各ページのbodyは、下に渡す「参照テキスト」から実際に引用・要約できる具体的な内容にしてください。「人それぞれです」のような何も言っていない一般論だけで終わらせるのは禁止です。titleを42文字以内、bodyを100文字以内にしてください。`,
    user: `主題は「${draft.primarySubject}」だけです。

--- 参照テキスト ---
${sourceText}
--- 参照テキストここまで ---

次の${plan.length}枚の構成に沿って、各ページのtitle/bodyを書いてください。構成の「factInstruction」は、そのページのbodyが実際に含むべき内容の指示です（そのままコピーせず、指示に従って参照テキストから内容を作ってください）。

構成:
${plan.map(slide => `${slide.order}. [${slide.kind}] 指示: ${slide.factInstruction}`).join("\n")}
${extraInstruction ?? ""}`,
  });

  if (result.slides.length !== plan.length) throw new Error("カルーセル説明文のページ数が指定構成と一致しません。");
  const byOrder = new Map(result.slides.map(slide => [slide.order, slide]));
  const slides = plan.map(slide => {
    const copied = byOrder.get(slide.order);
    if (!copied) throw new Error("カルーセル説明文のページ順が不足しています。");
    const title = copied.title.trim();
    const body = copied.body.trim();
    if (!title || !body || title.length > 42 || body.length > 100) throw new Error("カルーセル説明文の文字数が基準外です。");
    return { ...slide, title, body };
  });

  const combined = slides.map(slide => `${slide.title} ${slide.body}`).join(" ");
  assertNoBannedPatterns(combined);
  const cliches = AI_CLICHE_PATTERNS.filter(pattern => combined.includes(pattern));
  if (cliches.length > 0) throw new Error(`AIっぽい定型句が含まれています: ${cliches.join("、")}`);

  return slides;
}

export async function createCarouselSlideCopy(draft: GeneratedDraft, plan: CarouselSlidePlan[], sourceText: string): Promise<GeneratedCarouselSlide[]> {
  try {
    return await createCarouselSlideCopyOnce(draft, plan, sourceText);
  } catch (error) {
    if (!(error instanceof MedicalAdvertisingCopyError) && !(error instanceof Error && error.message.startsWith("AIっぽい"))) throw error;
    const reason = error instanceof MedicalAdvertisingCopyError ? `禁止表現（${error.matchedPatterns.join("、")}）` : error.message;
    return createCarouselSlideCopyOnce(draft, plan, sourceText, `\n重要: 前回は${reason}のため無効でした。参照テキストの具体的な事実だけを使って書き直してください。`);
  }
}

const SINGLE_SLIDE_SCHEMA = {
  type: "object",
  properties: { title: { type: "string" }, body: { type: "string" } },
  required: ["title", "body"],
} as const;

/** Generates copy for exactly one new content slide — used when staff add a page via the review UI. */
export async function generateSingleSlideCopy(
  subject: string,
  sourceText: string,
  kind: CarouselSlideKind,
  factInstruction: string
): Promise<{ title: string; body: string }> {
  const result = await invokeClaudeJSON<{ title: string; body: string }>({
    maxTokens: 4096,
    toolName: "submit_single_slide",
    toolDescription: "カルーセル1ページ分のtitle/bodyを提出する",
    schema: SINGLE_SLIDE_SCHEMA,
    system: "あなたは美容皮膚科のSNS編集者です。日本の医療広告に配慮した、画像1枚に一論点だけを示す短い日本語を書きます。効果保証、優位表現、価格・限定訴求、患者体験、症例、ビフォーアフター、架空の院内・施術描写を含めません。bodyは、渡された参照テキストから実際に引用・要約できる具体的な内容にしてください。「人それぞれです」のような一般論だけで終わらせるのは禁止です。titleを42文字以内、bodyを100文字以内にしてください。",
    user: `主題は「${subject}」だけです。\n\n--- 参照テキスト ---\n${sourceText}\n--- 参照テキストここまで ---\n\nこのページ（種類: ${kind}）のtitle/bodyを書いてください。指示: ${factInstruction}`,
  });
  validateSlideText(result.title, result.body);
  return result;
}

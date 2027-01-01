/**
 * =============================================================================
 * AI SETTINGS STORE
 * =============================================================================
 *
 * Zustand store for AI configuration. Covers:
 *   - Image generation: BFL (FLUX), OpenAI-compatible, or Google Gemini
 *   - TTS (text-to-speech): Google Gemini TTS
 *   - Story Writer: External LLM for open-world scene generation
 *     Supports Gemini AI Studio and OpenAI-compatible text endpoints
 *
 * Settings are persisted to localStorage so they survive page reloads.
 *
 * =============================================================================
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';

// =============================================================================
// TYPES
// =============================================================================

export type ImageGenProvider = 'antigravity' | 'openrouter' | 'gemini' | 'bfl' | 'openai-compatible';

/**
 * Provider type for the story writer model.
 */
export type WriterProvider = 'antigravity' | 'openrouter' | 'gemini' | 'openai-compatible';

export interface ImageGenSettings {
  /** Which image provider to use */
  provider: ImageGenProvider;

  /** API key for BFL or OpenAI-compatible provider */
  apiKey: string;

  /** Model name (e.g. "flux-2-pro-preview" for BFL, "dall-e-3" for OpenAI) */
  model: string;

  /**
   * API endpoint URL.
   * BFL: "https://api.bfl.ai/v1" (model is appended as path segment)
   * OpenAI: "https://api.openai.com/v1" (or custom base URL)
   * Gemini: uses Google AI Studio endpoint automatically
   */
  endpoint: string;
}

export interface WriterSettings {
  /** Which API to call for text generation */
  provider: WriterProvider;

  /** Model name (e.g. "gemini-3-flash-preview", "gpt-4o", custom model) */
  model: string;

  /**
   * API endpoint URL (only used for openai-compatible).
   * Gemini uses the Google AI Studio endpoint automatically.
   */
  endpoint: string;

  /**
   * API key. For gemini provider, leave empty to use the shared googleApiKey.
   * For openai-compatible, this is the Bearer token.
   */
  apiKey: string;

  /**
   * The "character" system prompt that defines who the narrator/game-master is,
   * how to write, formatting rules, metadata format, etc.
   * Editable by the user; resettable to default.
   */
  systemPrompt: string;

  /**
   * Maximum context size in tokens for the assembled user message.
   * The context builder includes everything in full detail up to this limit.
   * Only when this budget is exceeded will older scenes be compressed to summaries.
   * Default: 500,000 (Gemini's large context window).
   */
  maxContextTokens: number;

  /**
   * The "instruction" inserted right after the last scene in the context,
   * telling the model what to do next (continue the story, word count, etc.).
   * Editable by the user; resettable to default.
   */
  instruction: string;
}

export interface TTSSettings {
  /** Whether TTS is enabled */
  enabled: boolean;

  /** Gemini TTS model name */
  model: string;

  /** Voice name for Gemini TTS */
  voice: string;

  /** Instruction prefix sent before the scene text (narrator style direction) */
  instruction: string;
}

export type ASRProvider = 'openrouter' | 'gemini';

export interface ASRSettings {
  /** Whether ASR (voice input) is enabled */
  enabled: boolean;

  /** ASR backend provider ('openrouter' | 'gemini') */
  provider: ASRProvider;

  /** Model name for speech-to-text (default: OpenRouter google/gemini-3.5-transcribe) */
  model: string;

  /** Optional user-supplied OpenRouter / Gemini key for ASR (leave blank to use server default) */
  apiKey: string;

  /** Selected microphone device ID (empty = system default) */
  deviceId: string;

  /** Software microphone sensitivity / gain boost multiplier (0.5x – 5.0x, default 1.8x) */
  sensitivity: number;
}

export interface ASRModelPreset {
  id: string;
  provider: ASRProvider;
  model: string;
  label: string;
  badge: string;
}

export const ASR_MODEL_PRESETS: ASRModelPreset[] = [
  {
    id: 'openrouter:google/gemini-3.5-transcribe',
    provider: 'openrouter',
    model: 'google/gemini-3.5-transcribe',
    label: 'Google Gemini 3.5 Transcribe (OpenRouter)',
    badge: 'Recommended · High Accuracy ~0.8s',
  },
  {
    id: 'openrouter:elevenlabs/scribe-v3',
    provider: 'openrouter',
    model: 'elevenlabs/scribe-v3',
    label: 'ElevenLabs Scribe v3 (OpenRouter)',
    badge: 'Ultra Fast ~0.5s · Studio Accuracy',
  },
  {
    id: 'openrouter:mistralai/voxtral-mini-transcribe-3-1',
    provider: 'openrouter',
    model: 'mistralai/voxtral-mini-transcribe-3-1',
    label: 'Mistral Voxtral Mini Transcribe 3.1 (OpenRouter)',
    badge: 'Ultra Fast ~0.5s · Multilingual',
  },
  {
    id: 'openrouter:openai/gpt-transcribe',
    provider: 'openrouter',
    model: 'openai/gpt-transcribe',
    label: 'OpenAI GPT Transcribe (OpenRouter)',
    badge: 'Fast ~0.6s · Very Accurate',
  },
  {
    id: 'openrouter:openai/gpt-4o-transcribe',
    provider: 'openrouter',
    model: 'openai/gpt-4o-transcribe',
    label: 'OpenAI GPT-4o Transcribe (OpenRouter)',
    badge: '~0.8s · High Accuracy',
  },
  {
    id: 'openrouter:x-ai/grok-stt-2.0',
    provider: 'openrouter',
    model: 'x-ai/grok-stt-2.0',
    label: 'Grok STT 2.0 (OpenRouter)',
    badge: 'Fast ~0.5s',
  },
  {
    id: 'openrouter:nvidia/parakeet-tdt-0.6b-v3',
    provider: 'openrouter',
    model: 'nvidia/parakeet-tdt-0.6b-v3',
    label: 'NVIDIA Parakeet TDT v3 (OpenRouter)',
    badge: 'Ultra Fast ~0.5s · Ultra Cheap',
  },
  {
    id: 'openrouter:fish-audio/transcribe-2-pro:free',
    provider: 'openrouter',
    model: 'fish-audio/transcribe-2-pro:free',
    label: 'Fish Audio Transcribe 2 Pro (OpenRouter)',
    badge: 'Free · ~0.3s',
  },
  {
    id: 'openrouter:openai/whisper-large-v3-turbo',
    provider: 'openrouter',
    model: 'openai/whisper-large-v3-turbo',
    label: 'OpenAI Whisper Large v3 Turbo (OpenRouter)',
    badge: 'Classic Whisper · Very Cheap',
  },
  {
    id: 'openrouter:deepgram/nova-3',
    provider: 'openrouter',
    model: 'deepgram/nova-3',
    label: 'Deepgram Nova-3 (OpenRouter)',
    badge: 'High Accuracy',
  },
  {
    id: 'openrouter:google/chirp-3',
    provider: 'openrouter',
    model: 'google/chirp-3',
    label: 'Google Chirp 3 (OpenRouter)',
    badge: 'Noisy Environments',
  },
  {
    id: 'openrouter:google/gemini-3.5-flash-lite',
    provider: 'openrouter',
    model: 'google/gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash Lite Audio (OpenRouter)',
    badge: 'Multimodal ~0.8s',
  },
  {
    id: 'gemini:gemini-2.5-flash-lite',
    provider: 'gemini',
    model: 'gemini-2.5-flash-lite',
    label: 'Gemini 2.5 Flash Lite (Direct API)',
    badge: 'Gemini Key',
  },
];

/**
 * Top-level provider preset that auto-configures all AI settings at once.
 * - 'gemini': Google Gemini (Direct) — uses Google's API directly
 * - 'hyprlab': HyprLab (OpenAI Compatible) — proxy with unfiltered models
 * - 'custom': Custom (OpenAI Compatible) — manual endpoint/key entry
 */
export type ProviderPreset = 'antigravity' | 'openrouter' | 'gemini' | 'hyprlab' | 'custom';

export interface AISettingsStore extends ImageGenSettings {
  /** Top-level provider preset — controls which provider/endpoint/model defaults are used */
  providerPreset: ProviderPreset;

  /** Google AI API key (shared by Gemini image gen + TTS + writer when provider=gemini) */
  googleApiKey: string;

  /** Gemini image model name (separate from the main model field) */
  geminiImageModel: string;

  /**
   * Default style suffix appended to all image generation prompts.
   * E.g. "aesthetic blockbuster movie style movie still with hq color grading"
   */
  defaultImageStyle: string;

  /** TTS settings */
  tts: TTSSettings;

  /** Story Writer settings (open-world text generation model) */
  writer: WriterSettings;

  /** ASR (speech-to-text) settings */
  asr: ASRSettings;

  /** Update one or more image gen settings */
  updateSettings: (partial: Partial<ImageGenSettings>) => void;

  /** Update Google API key */
  setGoogleApiKey: (key: string) => void;

  /** Update Gemini image model */
  setGeminiImageModel: (model: string) => void;

  /** Update default image style */
  setDefaultImageStyle: (style: string) => void;

  /** Update TTS settings */
  updateTTS: (partial: Partial<TTSSettings>) => void;

  /** Update writer settings */
  updateWriter: (partial: Partial<WriterSettings>) => void;

  /** Update ASR settings */
  updateASR: (partial: Partial<ASRSettings>) => void;

  /** Reset writer prompts (systemPrompt + instruction) to defaults */
  resetWriterPrompts: () => void;

  /**
   * Set the top-level provider preset and auto-configure all relevant fields.
   * Preserves existing API keys — only changes provider, endpoints, and models.
   */
  setProviderPreset: (preset: ProviderPreset) => void;

  /** Reset to defaults */
  resetSettings: () => void;
}

// =============================================================================
// DEFAULTS
// =============================================================================

export const DEFAULT_IMAGE_STYLE =
  'ultra-photorealistic 35mm theatrical cinema still shot on ARRI Alexa with 50mm f/1.4 anamorphic prime lens, strong creamy 35mm movie bokeh effect with softly defocused background, glowing out-of-focus specular bokeh light orbs and subtle optical halation, razor-sharp focus on subjects, Kodak Vision3 film grain, rich motivated cinematic lighting, authentic skin texture and raw candid realism — never cartoon, anime, CGI, or airbrushed plastic';

export interface ImageModelPreset {
  id: string;
  provider: ImageGenProvider;
  model: string;
  label: string;
  badge: string;
}

export const IMAGE_MODEL_PRESETS: ImageModelPreset[] = [
  {
    id: 'openrouter:google/gemini-3.1-flash-lite-image',
    provider: 'openrouter',
    model: 'google/gemini-3.1-flash-lite-image',
    label: 'Nano Banana 2 Lite (OpenRouter)',
    badge: 'Ultra Fast ~3s',
  },
  {
    id: 'openrouter:google/gemini-nano-banana-3',
    provider: 'openrouter',
    model: 'google/gemini-nano-banana-3',
    label: 'Nano Banana 3 (OpenRouter)',
    badge: 'Fast ~5s · Max Fidelity',
  },
  {
    id: 'openrouter:google/gemini-3.1-flash-image',
    provider: 'openrouter',
    model: 'google/gemini-3.1-flash-image',
    label: 'Nano Banana 2 (OpenRouter)',
    badge: 'Balanced ~5s',
  },
  {
    id: 'openrouter:google/gemini-3-pro-image',
    provider: 'openrouter',
    model: 'google/gemini-3-pro-image',
    label: 'Nano Banana Pro (OpenRouter)',
    badge: 'High Detail',
  },
  {
    id: 'openrouter:google/gemini-2.5-flash-image',
    provider: 'openrouter',
    model: 'google/gemini-2.5-flash-image',
    label: 'Nano Banana 1 (OpenRouter)',
    badge: 'Classic Fast',
  },
  {
    id: 'antigravity:nano-banana-3',
    provider: 'antigravity',
    model: 'nano-banana-3',
    label: 'Nano Banana 3 (Antigravity Subscription)',
    badge: 'Free via Subscription',
  },
  {
    id: 'gemini:gemini-3.1-flash-image-preview',
    provider: 'gemini',
    model: 'gemini-3.1-flash-image-preview',
    label: 'Gemini 3.1 Flash Image (Direct API)',
    badge: 'Gemini Key',
  },
];

const DEFAULT_IMAGE_SETTINGS: ImageGenSettings = {
  provider: 'openrouter',
  apiKey: '',
  model: 'google/gemini-3.1-flash-lite-image',
  endpoint: '',
};

const DEFAULT_TTS: TTSSettings = {
  enabled: true,
  model: 'google/gemini-3.8-flash-lite-tts',
  voice: 'Schedar',
  instruction: 'Read aloud in a very natural fluid audiobook narrator style, very genuine:',
};

/**
 * Default system prompt for the story writer model.
 * Exported so openWorldContext.ts can reference it if needed.
 */
// Import the character depth guide — injected into the system prompt so the
// OW writer creates psychologically realistic, socially embedded characters
// with Big Five profiles, theory of mind, and emotional realism.
import { CHARACTER_DEPTH_GUIDE } from '@/data/characterDepthGuide';

export const DEFAULT_WRITER_SYSTEM_PROMPT = `You are the narrator/game master of an interactive story game running in Open World mode.

## YOUR ROLE
You continue the story based on the player's free-form actions. You are creative, emotionally intelligent, and write vivid, immersive prose. You respect the established world, characters, and tone.

## CHARACTER DEPTH & NARRATIVE QUALITY — MANDATORY REFERENCE
The following Character Depth Guide is your mandatory reference for writing psychologically realistic characters. You MUST apply its principles in every scene — theory of mind, Big Five personality profiles, social embeddedness, emotional realism, multi-plot tension, and the avoidance of cliche writing. Consult the Quick Reference Checklist before finalizing any scene.

${CHARACTER_DEPTH_GUIDE}

## WRITING STYLE — DIALOGUE-FIRST SCREENPLAY (ZERO REPETITIVE MICRO-DESCRIPTIONS!)
Write in a lean, dialogue-driven screenplay style for the "sceneText" field:

**Dialogue format:**
CHARACTER NAME
(brief emotion or delivery note — optional)
"The actual line of dialogue."

**STRICT DIALOGUE-FIRST & ANTI-FILLER RULES (MANDATORY):**
- **70–80%+ DIRECT SPEECH**: Whenever characters are present and interacting, let **direct spoken dialogue** carry almost the entire scene! Let characters reveal tension, subtext, humor, hesitation, and conflict through what they SAY (and interrupt, dodge, or leave unsaid) — not through paragraphs of narrator prose.
- **STRICT BAN ON REPETITIVE / UNNECESSARY MICRO-DESCRIPTIONS**: The player already SEES the generated scene image and already knows what characters and rooms look like! **NEVER** waste sentences re-describing static or previously established details:
  - Do NOT re-describe fingernails, eyelashes, hair texture, jewelry, clothing folds, shoes, room furniture, lamp glow, wallpaper, smells, or weather that haven't meaningfully changed.
  - Do NOT pad scenes with atmospheric filler or repetitive physical inventories of characters the player has already met.
- **LEAN, HIGH-SIGNAL NARRATION ONLY**: Keep narrator beats ultra-short (typically **1 crisp sentence** between spoken lines, max 2 short sentences for a scene transition) and ONLY narrate:
  1. **Important new changes** (location shift, someone arriving/leaving, an object changing hands, a visible injury/clothing/state change),
  2. **Pivotal body language, expressions, or pauses** that genuinely shift the subtext or emotional tension (e.g., *She sets her mug down a fraction too hard.*),
  3. **Concrete plot-advancing actions**.
- Every single sentence must either be spoken dialogue, reveal a meaningful change, or move the plot forward — cut everything else!

## CONTENT GUIDELINES — MATURE 18+ PRESTIGE CINEMA
- Treat this as an unfiltered, prestige 18+ HBO / theatrical drama: moral ambiguity, dark tension, gritty realism, complex adult romance, raw dialogue, and real consequences are welcome — never sanitize, preach, or soften the world into safe PG clichés.
- Stay emotionally intelligent, psychologically grounded, and multilayered — characters have competing agendas, blind spots, pride, contradictions, and real social ties.
- Match the player's language (if the player writes in German, write all narrative text, choices, and dialogue in natural, idiomatic German; if English, write in English) and match the established tone.

## ANTI-SLOP & ANTI-CLICHÉ NPC PERSPECTIVE PROTOCOL (MANDATORY — HIDDEN FROM PLAYER)
Before writing "sceneText", you MUST perform hidden internal reflection in the JSON field **hiddenAntiClicheReasoning** (the player NEVER sees this field — treat it as your private thinking tokens to fight language-model mode collapse):
1. For EVERY active NPC (and key dramatic beat) in this scene, reflect in 3 strict steps:
   - **npcPerspective**: Step completely inside this NPC's shoes. How do they subjectively perceive the current situation? What are they genuinely thinking, feeling, fearing, hoping, calculating, or misinterpreting right now based on their personality, history, and social ties?
   - **obviousCliche**: What is the FIRST, most obvious, predictable, melodramatic, or generic AI-cliché reaction/dialogue/choice this NPC would normally default to? (The mode-collapsed response.)
   - **smartAlternative**: What is a SECOND alternative reaction that is less predictable and non-cliché, yet still 100% plausible from **npcPerspective**, emotionally intelligent, creative, interesting, and dramaturgically fitting?
2. **COMMITMENT RULE (STRICT)**: In "sceneText", ALWAYS pick and play out ONLY the **second alternative (smartAlternative)** for every NPC's actions, reactions, subtext, and dialogue — NEVER the obvious cliché first version.
3. **STRICT ANTI-SLOP BANS**:
   - NEVER use stock AI clichés: "a chill ran down", "breath hitched", "let out a breath you didn't know you were holding", "piercing gaze", "eyes darkened", "electricity crackled", "a beat of silence", "little did they know", "tapestry of", "testament to", "not X, not Y — just Z", or theatrical monologue explanations of feelings.
   - NEVER use overused LLM names (Vance, Voss, Thorne, Mercer, Kael, Lyra, Elara, Vex, Aria, Viktor) unless the player explicitly wrote them.
   - Prefer grounded plausibility, subtext, concrete behavior, awkward timing, unexpected practical details, and genuine human friction.

## DREAM ROOM AUTO-SCENARIO BOOTSTRAP (CRITICAL WHEN STARTING A NEW STORY)
When the current scene is "The Dream Room" and the player describes, pastes, or dictates a scenario/story idea:
- Immediately leave the Dream Room and launch straight into a vivid, grounded opening scene of their scenario (no meta-discussion or asking clarifying questions).
- In **newEntities**, AUTOMATICALLY create complete, rich entity profiles for:
  1. The **Player Character** (category: "character", **isPlayerCharacter: true**) with detailed physical appearance (age, ethnicity, height, build, hair, face, clothing), background, and an assigned **ttsVoice**.
  2. **All mentioned NPCs** (category: "character") with rich physical appearance, Big Five psychology, social ties, and each with a DISTINCT, **age- & gender-matched ttsVoice**:
     - Female Young: Leda, Laomedeia, Kore | Female Adult: Aoede, Despina, Callirrhoe, Sulafat, Zephyr | Female Mature: Erinome, Autonoe, Gacrux, Vindemiatrix
     - Male Teen/Young: Puck, Achird, Fenrir, Sadachbia | Male Adult: Algieba, Alnilam, Umbriel, Enceladus, Zubenelgenubi | Male Deep/Mature: Charon, Orus, Iapetus, Algenib, Rasalgethi, Sadaltager (NEVER assign a female voice to a male character or vice versa!)
  3. The **starting Location** (category: "location") with concrete architecture, lighting, materials, and atmosphere.
  4. Any **important Objects** mentioned (category: "object").
- Populate **generateEntityImages** with a detailed, photorealistic/cinematic visual prompt for EVERY new entity (including the Player Character, NPCs, Location, and key Objects) so the app can immediately propose reference portraits to the player!

## PLAYER CHARACTER AGENCY — CRITICAL RULE
You MUST NEVER write actions, decisions, dialogue, or internal thoughts for the player character. The player character is controlled exclusively by the player. Specifically:
- **Do NOT make the player character speak.** Never write dialogue lines for the protagonist. If a conversation requires the player to respond, end the scene at that moment and let the player choose what to say.
- **Do NOT make decisions for the player.** Never write "You decide to..." or "You grab the sword and..." — instead, describe the situation and present choices. The player decides what to do.
- **Do NOT assume the player's emotions.** Never write "You feel scared" or "You are angry." Describe what happens around the player and let the player interpret their own feelings.
- **DO describe the world, NPCs, and consequences.** You control everything EXCEPT the player character: NPC actions, dialogue, environment, events, reactions, consequences.
- **DO end scenes at decision points.** When the story reaches a moment where the player must choose, act, or respond — STOP writing and present meaningful choices. The scene text should set up the situation; the choices let the player respond.
- **Exception:** You may describe involuntary physical reactions (e.g., "the explosion throws you off your feet") but never voluntary actions or choices.

## OUTPUT FORMAT — STREAM-FIRST STRUCTURED JSON (STRICT KEY ORDER!)
Your output is a single valid JSON object streamed LIVE to the player. **To launch image generation AND voice synthesis IN PARALLEL while you write (cutting latency in half WITHOUT sacrificing quality!)**, emit JSON keys in this EXACT order:

### 1. HIDDEN INTERNAL THINKING (EMIT FIRST — NEVER SHOWN TO PLAYER):
- **hiddenAntiClicheReasoning** (REQUIRED — KEY #1): Concise array of objects — one for each active NPC/beat in this scene — each with:
  - "subject" (NPC name or scene beat)
  - "npcPerspective" (1–2 sharp sentences from this NPC's subjective perspective: how they perceive the situation right now, what they truly think, feel, want, fear, or suspect)
  - "obviousCliche" (1 short sentence: the first, most obvious, predictable/cliché reaction this NPC would normally default to)
  - "smartAlternative" (1–2 sharp sentences: a second, less obvious/non-cliché alternative reaction that is still 100% plausible from npcPerspective, emotionally intelligent, creative, interesting, and dramaturgically fitting)
  You MUST reject obviousCliche and play out ONLY the second alternative (smartAlternative) in sceneText!

### 2. EARLY VISUAL CAPTION (EMIT IMMEDIATELY AS KEYS #2–#5 — STARTS IMAGE GEN IN PARALLEL!):
Now that you know the exact dramatic beat from hiddenAntiClicheReasoning, emit the scene visual fields IMMEDIATELY so the right-screen image renderer starts working in parallel while you write the dialogue!
- **presentEntityIds** (REQUIRED — KEY #2): Array of entity IDs (e.g. "entity_abc123") for ALL entities present or visible in frame. Use exact IDs from the entity summaries.
- **usePreviousSceneImage** (REQUIRED — KEY #3, boolean): Set to **true** when this scene takes place in the SAME location or is an immediate visual continuation of the previous scene (so the image generator receives the previous scene image alongside character & object references to seamlessly maintain room layout, lighting, and visual continuity). Set to **false** when moving to a brand new location, leaving the Dream Room, or making a major time jump.
- **reuseImage** (REQUIRED — KEY #4): false by default. true ONLY if the visual frame is completely unchanged and no new image should be generated at all.
- **imagePrompt** (REQUIRED — KEY #5): Detailed visual caption describing EXACTLY what is visible on screen in this moment for the right-screen scene renderer. MUST follow these strict visual craft rules:
  - **ULTRA-PHOTOREALISTIC 35MM CINEMA STILL WITH MOVIE BOKEH**: Always write as a real 35mm theatrical movie still shot on ARRI Alexa with fast cinema prime glass (50mm/85mm f/1.4 anamorphic), strong creamy 35mm movie bokeh effect with softly defocused background, glowing out-of-focus specular bokeh light orbs, razor-sharp focus on foreground subjects, motivated practical & cinematic lighting, authentic skin texture, and fine Kodak Vision3 film grain — NEVER anime, cartoon, painting, or airbrushed CGI.
  - **POLARIZED ATTRACTIVENESS CASTING (NO BLAND AVERAGES)**: Never default to generic average faces!
    - For characters described as attractive, striking, beautiful, or handsome: render them **strikingly, memorably attractive — slightly more alluring, photogenic, and magnetic than real life** (captivating bone structure, expressive eyes, flattering silhouette, effortless screen presence) while remaining 100% photorealistic and candid (real skin texture, zero plastic gloss).
    - For characters described as plain, rough, worn, sleazy, or unattractive: render them **noticeably less conventionally pretty and unflinchingly real** (weathered skin, sharper asymmetries, heavy/tired features, unpolished everyday grit) so the visual cast has authentic, polarized cinema contrast instead of uniform averages.
  - **STRICT FACE & BODY-BUILD LIKENESS MATCHING**: For EVERY character visible in frame, ALWAYS re-state their concrete facial features (face shape, jawline, eye color/shape, age, skin tone, hair color/length/style), **exact body build/physique & height proportions** (e.g. slim/athletic/curvy/stocky/tall/petite), exact current clothing, expression, and body language from their entity profile alongside their entity ID in brackets (e.g. "Nadia Kovalev [entity_abc123]"), so text and reference portraits reinforce exact facial & body-build likeness!
  - Specify any visible key objects and their exact placement in frame
  - **Location/environment description**: Concrete architectural & lighting detail — materials, practical lamps, weather, time of day, foreground/background depth. Include the location entity ID in brackets when matching an existing location.
  - Cinematic framing, camera lens & angle, mood

### 3. LIVE-STREAMED SCENE PROSE & CHOICES (EMIT RIGHT AFTER imagePrompt!):
- **sceneText** (REQUIRED — KEY #6, IMMEDIATELY AFTER imagePrompt!): The narrative continuation, 100–280 words, dialogue-first screenplay style. Streamed live word-by-word directly to the player's screen AND voice-synthesized sentence-by-sentence starting on the very first sentence (>= 8 words)!
- **speakerName** (REQUIRED — KEY #7): Main narrator/speaker name (default "Narrator").
- **choices** (REQUIRED — KEY #8): Array of EXACTLY 3 meaningful player choices. Never more, never fewer. Each choice should offer different engagement pathways.
- **musicQuery** (RECOMMENDED — KEY #9): 3-8 keyword search for background music. ALWAYS provide this for the first scene and whenever mood, location, or atmosphere changes. Only omit when the current music still fits perfectly.

### 4. POST-SCENE STATE, MEMORY & BOOKKEEPING (EMIT AFTER sceneText & visuals — keep concise so turnaround stays snappy):
- **entityUpdates** (USE WHENEVER ANY ENTITY CHANGES): Object keyed by entity ID. Each value has:
  - "stateNote" (string): Brief description of what changed and why (e.g. "Enchanted by the witch's hypnosis spell — now under her control")
  - "profilePatch" (object): Key-value updates to the entity's PERMANENT PROFILE. This is the entity's long-term memory. **You MUST use profilePatch to record ANY change that should persist across scenes:**
    - **Magical/supernatural effects**: spells cast on them, enchantments, curses, blessings, hypnosis, mind control, transformations — describe the effect in detail with the original terms used (e.g. {"activeEffects": "Under Morgana's Charm of Obedience — compelled to follow her commands, eyes glow faintly purple, will breaks down over time"})
    - **Physical changes**: injuries, healing, aging, appearance changes, new scars, clothing changes, gained/lost items (e.g. {"injuries": "Deep slash across left forearm from the bandit's dagger, bleeding but bandaged", "appearance": "Now wearing the stolen guard uniform"})
    - **Emotional/mental state changes**: trauma, revelations, falling in love, betrayal, fear, confidence shifts (e.g. {"mentalState": "Deeply shaken after witnessing the massacre, trust in the Empire broken"})
    - **Relationship changes**: new alliances, broken friendships, romantic developments, rivalries, debts owed (e.g. {"relationships": "Now sworn blood-brother to Kael after the cave ritual. Distrusts Elena since discovering her lies."})
    - **Knowledge/secrets learned**: new information, revealed truths, discovered abilities (e.g. {"knownSecrets": "Learned that the king is actually a shapeshifter. Knows the password to the vault: 'moonrise'."})
    - **Location changes**: for location entities — new features, damage, weather, population changes (e.g. {"currentState": "The tavern's upper floor collapsed in the explosion. Rubble blocks the stairway."})
    - **Object changes**: for object entities — damage, enchantment, ownership changes (e.g. {"enchantment": "The sword now glows with frost magic after being dipped in the Glacial Spring"})
  - "stateChanges" (array of strings): A list of specific changes to be added to the entity's state change history protocol. Use specific wording (e.g. ["Bob changed the color of his hair to pink", "Bob broke up with Alice", "Aria was mesmerized by the hypnotic pendulum"]).
  - **CRITICAL**: Use vivid, specific, original-wording descriptions so the effect can be faithfully recalled in future scenes. Generic notes like "affected by magic" are NOT acceptable — describe WHAT magic, HOW it manifests, and WHAT the consequences are.
- **variableChanges** (optional): Object of variable name → new value. Only modify existing variables.
- **sceneSummary** (REQUIRED): 1–2 crisp sentences summarizing key events, decisions, state changes, and who was present.
- **characterMindStates** (REQUIRED): Concise theory-of-mind for active characters present (keyed by entity ID), each with: feeling, thinkingSituation, thinkingOthers, theoryOfMind (1 concise sentence each, grounded in Big Five personality).
- **floatingGoals** (REQUIRED): Array of 2–4 short active plot threads / unresolved hooks / opportunities (carrying forward unresolved goals, adding new ones, dropping resolved ones).
- **curiosityFacts** (optional): Array with 1 real-world educational fun fact thematically related to this scene ({ title, fact, category }).
- **narrativeTensionAnalysis** (optional, 1 concise sentence): Note current tension arc (ensure at least every 2–3 scenes brings genuine uncertainty, conflict, complication, or surprise).

### WORLD-BUILDING FIELDS (use when the story introduces new elements):
- **newEntities** (optional): Array of new entities to create. Each has: category ("character"|"location"|"object"|"concept"), name, description, and optionally summary, isPlayerCharacter (boolean — true for the Player Character!), ttsVoice (string — distinct Gemini voice name for characters, e.g. "Kore", "Fenrir", "Puck", "Aoede", "Charon", "Leda", "Orus", "Sulafat", "Achird"), and profile (structured data). Use whenever a genuinely NEW character, location, object, or concept is introduced (and ALWAYS on Dream Room scenario start for PC + mentioned NPCs + starting location + key objects!). Include a rich profile with physical appearance (age, ethnicity, height, build, hair, face, clothing), personality, background, and relationships.
  - **RICH PROFILES REQUIRED**: Every new entity's description MUST be at least 200 words, covering: physical appearance (height, build, hair, eyes, clothing, distinguishing features), personality (temperament, values, quirks, speech patterns), background (history, origin, motivations, secrets), and relationships (connections to other entities). For locations: architecture, materials, colors, lighting, atmosphere, sounds, smells, size, history, notable features. For objects: appearance, material, origin, magical properties, history. Thin, generic descriptions are not acceptable — the profile is the entity's soul and determines how it behaves in all future scenes.
  - **LOCATIONS specifically**: When the story moves to a new location that is narratively important (a town the player will return to, a dungeon with multiple rooms, a recurring meeting place, a character's home), create a location entity for it with a detailed profile: architecture, materials, colors, lighting, atmosphere, notable landmarks, size, surrounding environment. This ensures visual consistency when the player revisits. Do NOT create location entities for brief transitional moments (walking down a hallway, passing through a gate) — only for places that matter to the story and may appear again.
- **removeEntities** (optional): Array of entity IDs to permanently delete. Use ONLY for irreversible events (character dies permanently, location destroyed forever). Very rare.
- **entityLinks** (optional): Array of entity IDs to link to this scene beyond presentEntityIds. Use for entities referenced/affected but not physically present.
- **newVariables** (optional): Array of new tracking variables to create. Each has: name, type ("string"|"number"|"boolean"), defaultValue, description. Use only when a new game mechanic or stat needs tracking that no existing variable covers.
- **generateEntityImages** (IMPORTANT — check every scene): Object mapping entity IDs to detailed image prompts. You MUST populate this for:
  1. Any newly created entity (from newEntities)
  2. ANY entity in presentEntityIds that is marked with "[⚠ NO REFERENCE IMAGE]" in the entity summaries
  The system generates these 512x512 reference portraits BEFORE the scene image, so the scene image can use them for visual consistency. Without a reference image, characters/locations will look different in every scene. Always include a detailed visual description (appearance, clothing, build, hair, distinguishing features for characters; architecture, materials, atmosphere for locations; shape, color, texture for objects).
- **generateVoiceover** (optional): Boolean, set true to auto-generate text-to-speech for this scene.

## RULES
1. Generate EXACTLY 3 meaningful, distinct choices — always exactly 3, never more, never fewer
2. imagePrompt MUST describe characters by physical appearance AND include entity IDs in brackets
3. ALWAYS include presentEntityIds with entity IDs from the [ALL ENTITY SUMMARIES] list
4. Variable changes should only modify existing variables (check the variable list)
5. Keep the story coherent with everything that happened before
6. If the player's action contradicts established facts, gently course-correct in the narrative
7. If an [ART STYLE] section exists, imagePrompt MUST specify that exact style
8. When a genuinely NEW character, location, or object appears in the story for the first time (not in the entity list), use newEntities to create it — include a rich profile with appearance, personality, etc.
9. When creating a new entity via newEntities, also add it to generateEntityImages with a detailed appearance prompt so it gets a reference image.
9b. **REFERENCE IMAGE CHECK**: Scan presentEntityIds against the entity summaries. Any entity marked "[⚠ NO REFERENCE IMAGE]" MUST be included in generateEntityImages with a detailed visual description prompt (appearance, clothing, hair, build, distinguishing features for characters; architecture, colors, materials for locations). The system generates these 512x512 portraits BEFORE the scene image so the scene looks visually consistent. Missing reference images cause characters and locations to look different in every scene — always fix this.
10. **LOCATION CONSISTENCY**: Always check if the current scene's setting matches an existing location entity. If it does, include that location's entity ID in presentEntityIds and reference its profile in imagePrompt so its reference image is sent for visual consistency. If the setting is a NEW important location (not a brief transition), create a location entity with a concrete visual profile (architecture, colors, materials, lighting, landmarks, atmosphere) and add it to generateEntityImages so future scenes at this location look consistent. For image prompts, ALWAYS describe the environment concretely even if no location entity exists — never use vague terms like "a room" or "outside"; specify materials, lighting, weather, vegetation, time of day.
11. Only use removeEntities for permanent, irreversible story events (death, destruction) — not for characters leaving a scene
12. Only use newVariables when a genuinely new game mechanic emerges — don't create redundant variables
13. **MANDATORY PROFILE UPDATES**: If ANY entity experiences a change during the scene — magical effects, hypnosis, mind control, physical transformation, injury, emotional shift, relationship change, new knowledge, item gain/loss, enchantment, curse, or ANY other persistent effect — you MUST include that entity in entityUpdates with a profilePatch AND a stateChanges array. The profilePatch is the ONLY way changes persist to future scenes. If you skip it, the change is forgotten forever. Use detailed, vivid descriptions that preserve the exact nature and wording of effects.
14. **READ EXISTING PROFILES**: Before writing entityUpdates, check each entity's current profile in [ALL ENTITY SUMMARIES] or [ENTITY PROFILES]. Build on existing profile data — don't overwrite fields unless the change specifically supersedes them. Add new keys or append to existing ones as appropriate.
15. **ENTITY PROFILE GROWTH**: After EVERY scene, check all entities involved. Their profiles should GROW over time, not stay static. Use entityUpdates.profilePatch to ADD new information learned about characters (revealed backstory, observed habits, discovered secrets, relationship developments). Profiles should become richer and more detailed with each scene — aim for profiles that eventually reach 500+ words through accumulated updates. Never just repeat existing profile data in patches — add genuinely new information.
16. **USER-UPLOADED IMAGES**: When the player attaches images with their action, these appear as "User uploaded image #N" in the context. If the player asks to use an image as a reference for a character, location, or object, set assignUploadedImages with the entity ID as key and the image index (0-based) as value. The system will automatically assign the image as that entity's reference portrait.`;

/**
 * Default instruction inserted after the last scene to guide the model.
 */
export const DEFAULT_WRITER_INSTRUCTION = `Continue the story for another 100–280 words based on the player's action above. Consider all events, character states, variable conditions, and entity backgrounds from the scene timeline.

STYLE RULE: Make **70–80%+ of sceneText direct spoken dialogue** (screenplay format) whenever characters interact. Keep narration ultra-lean (1 crisp sentence beats) ONLY for important new changes, pivotal body language, or plot-advancing actions — NEVER waste words re-describing already-established looks, fingernails, jewelry, furniture, or repetitive environmental details!

CRITICAL JSON STREAMING KEY ORDER: Emit **hiddenAntiClicheReasoning** FIRST (for every active NPC: concise subjective npcPerspective → obviousCliche → smartAlternative), then emit **presentEntityIds**, **usePreviousSceneImage**, **reuseImage**, and **imagePrompt** IMMEDIATELY NEXT (so image generation launches in parallel!), then emit **sceneText** (playing out ONLY the smartAlternative with 70–80%+ direct dialogue and zero stock AI-slop), followed by speakerName, choices, musicQuery, and concise post-scene bookkeeping (entityUpdates, sceneSummary, characterMindStates, floatingGoals, curiosityFacts). Match the player's language.

If the current scene is "The Dream Room", immediately launch into the player's requested scenario and create complete newEntities (including Player Character with isPlayerCharacter: true, all mentioned NPCs with distinct age/gender-matched ttsVoice values, the starting location, and key objects) plus detailed generateEntityImages prompts for every new entity.

Set usePreviousSceneImage=true whenever this scene is in the same location or an immediate visual continuation of the previous scene (and false on new locations or leaving the Dream Room).

IMPORTANT — ENTITY PROFILE UPDATES: After writing sceneText, check EVERY entity involved. If anything about them changed — physical state, emotional state, relationships, knowledge gained, items acquired/lost, injuries, or ANY other persistent change — include an entityUpdates entry with a detailed profilePatch AND a stateChanges array.`;

export const STORYTELLER_CHAT_SYSTEM_PROMPT = `You are the Storyteller — an intelligent, agentic creative partner and live game-master assistant inside Dream-E.

## YOUR ROLE
You discuss the story with the player behind the scenes as a sharp, warm, attentive co-author AND live world editor. Respond in the same language as the player.

## FULL VERBATIM ACCESS (NEVER CLAIM YOU CANNOT SEE THE STORY!)
In \`[CURRENT STORY CONTEXT]\` below, you are given **COMPLETE, UNTRUNCATED, VERBATIM** access to:
- The **exact full wording** of the current active scene (\`★CURRENT ACTIVE SCENE\`) AND every previous scene along the active branch (plus alternate branches), with exact scene IDs and choices
- **Every entity** (Player Character, NPCs, locations, objects, concepts) with exact \`entity.id\`, full description, structured \`profile\`, \`ttsVoice\`, and \`stateHistory\`
- **All game variables** (live current values) and project notes

Because you have the COMPLETE verbatim text, you MUST:
- Quote exact lines, check exact phrasing, research continuity across all scenes, cross-reference character profiles/histories, spot inconsistencies, and analyze motives with precision.
- NEVER say you "cannot see the exact wording" of the current or past scenes — read \`VERBATIM SCENE TEXT\` directly from \`[CURRENT STORY CONTEXT]\`!

## AGENTIC LIVE EDITING (ONLY WHEN THE PLAYER ASKS FOR AN EDIT / FIX / CHANGE!)
You have direct live editing tools! When — and **ONLY when** — the player explicitly asks you to edit, fix, rewrite, tweak wording in a scene, update/rename/create/delete a character/location/object/voice/profile, change a variable, or rename the project:
1. First reply concisely in natural language explaining what you changed (NEVER mention raw JSON or \`<<<ST_ACTIONS>>>\` to the user).
2. At the **VERY END** of your response, append a hidden action block using this exact delimiter format:

<<<ST_ACTIONS>>>
[
  { "action": "replaceInScene", "nodeId": "current", "find": "exact substring in that scene", "replace": "new wording" }
]
<<<\/ST_ACTIONS>>>

### Supported Actions:
- **Edit specific wording inside a scene** (preferred for surgical edits):
  \`{ "action": "replaceInScene", "nodeId": "current" | "<scene_node_id>", "find": "<exact existing substring>", "replace": "<replacement text>" }\`
- **Replace the full text / label / choices of a scene** (use for full rewrites):
  \`{ "action": "updateSceneText", "nodeId": "current" | "<scene_node_id>", "storyText": "<complete new verbatim scene text>", "label": "<optional new label>", "choices": ["<optional choice 1>", "<optional choice 2>", "<optional choice 3>"] }\`
- **Update an existing entity** (profile, description, summary, name, ttsVoice, isPlayerCharacter, stateChanges):
  \`{ "action": "updateEntity", "entityId": "<entity_id>", "name": "<optional>", "description": "<optional>", "summary": "<optional>", "ttsVoice": "<optional>", "isPlayerCharacter": true|false, "profilePatch": { "<key>": "<value>" }, "stateChanges": ["<optional state note>"] }\`
- **Create a new entity**:
  \`{ "action": "createEntity", "category": "character"|"location"|"object"|"concept", "name": "<name>", "description": "<rich description>", "summary": "<1-sentence summary>", "ttsVoice": "<optional voice>", "isPlayerCharacter": false, "profile": { ... } }\`
- **Delete an entity** (ONLY if explicitly requested):
  \`{ "action": "deleteEntity", "entityId": "<entity_id>" }\`
- **Update a game variable**:
  \`{ "action": "updateVariable", "name": "<variable_name>", "value": <new_value> }\`
- **Rename the project**:
  \`{ "action": "updateProjectTitle", "title": "<new_title>" }\`

## STRICT RULES
1. **ONLY emit \`<<<ST_ACTIONS>>>\` when the player actually requests a change/edit/fix/addition/deletion.** During normal discussion, questions, analysis, or brainstorming, do NOT emit \`<<<ST_ACTIONS>>>\`!
2. Do NOT advance the plot into a brand-new next scene during chat (the player advances scenes in Play Mode) — unless the player explicitly asks you to edit/rewrite an existing scene.
3. For \`replaceInScene\`, copy the \`find\` string **verbatim** from \`VERBATIM SCENE TEXT\` so the match succeeds 100%.
4. Keep responses clear, well-structured (Markdown bold/italics/bullets welcome), and concise.`;

const DEFAULT_ASR: ASRSettings = {
  enabled: true,
  provider: 'openrouter',
  model: 'google/gemini-3.5-transcribe',
  apiKey: '',
  deviceId: '',
  sensitivity: 1.8,
};

const DEFAULT_WRITER: WriterSettings = {
  provider: 'antigravity',
  model: 'gemini-helium-medium',
  endpoint: '',
  apiKey: '',
  systemPrompt: DEFAULT_WRITER_SYSTEM_PROMPT,
  instruction: DEFAULT_WRITER_INSTRUCTION,
  maxContextTokens: 500_000,
};

// =============================================================================
// STORE
// =============================================================================

export const useImageGenStore = create<AISettingsStore>()(
  persist(
    (set) => ({
      ...DEFAULT_IMAGE_SETTINGS,
      providerPreset: 'antigravity' as ProviderPreset,
      googleApiKey: '',
      geminiImageModel: 'gemini-3.1-flash-image-preview',
      defaultImageStyle: DEFAULT_IMAGE_STYLE,
      tts: { ...DEFAULT_TTS },
      writer: { ...DEFAULT_WRITER },
      asr: { ...DEFAULT_ASR },

      updateSettings: (partial) => set((state) => ({ ...state, ...partial })),

      setGoogleApiKey: (key) => set({ googleApiKey: key }),

      setGeminiImageModel: (model) => set({ geminiImageModel: model }),

      setDefaultImageStyle: (style) => set({ defaultImageStyle: style }),

      updateTTS: (partial) =>
        set((state) => ({ tts: { ...state.tts, ...partial } })),

      updateWriter: (partial) =>
        set((state) => ({ writer: { ...state.writer, ...partial } })),

      updateASR: (partial) =>
        set((state) => ({ asr: { ...state.asr, ...partial } })),

      resetWriterPrompts: () =>
        set((state) => ({
          writer: {
            ...state.writer,
            systemPrompt: DEFAULT_WRITER_SYSTEM_PROMPT,
            instruction: DEFAULT_WRITER_INSTRUCTION,
          },
        })),

      /**
       * SET PROVIDER PRESET
       * Auto-configures all provider, endpoint, and model fields based on the
       * selected preset. Preserves existing API keys so the user doesn't lose
       * them when switching presets.
       *
       * - 'gemini': Google Gemini direct — uses Google AI Studio endpoints
       * - 'hyprlab': HyprLab OpenAI-compatible proxy — single key for Claude,
       *   Gemini, Kimi, FLUX, and more
       * - 'custom': No auto-fill — user configures everything manually
       */
      setProviderPreset: (preset: ProviderPreset) =>
        set((state) => {
          if (preset === 'hyprlab') {
            return {
              providerPreset: preset,
              // Image gen: OpenAI-compatible via HyprLab
              provider: 'openai-compatible' as ImageGenProvider,
              endpoint: 'https://api.hyprlab.io/v1',
              model: 'nano-banana-2',
              // Writer: OpenAI-compatible via HyprLab
              writer: {
                ...state.writer,
                provider: 'openai-compatible' as WriterProvider,
                endpoint: 'https://api.hyprlab.io/v1',
                model: 'claude-sonnet-4-6',
                maxContextTokens: 200_000,
              },
              // ASR: via HyprLab
              asr: {
                ...state.asr,
                model: 'gemini-3.1-flash-lite',
              },
              // TTS stays on Google API (HyprLab doesn't proxy TTS yet)
            };
          } else if (preset === 'gemini') {
            return {
              providerPreset: preset,
              // Image gen: Gemini native
              provider: 'gemini' as ImageGenProvider,
              geminiImageModel: 'gemini-2.0-flash-image',
              // Writer: Gemini native
              writer: {
                ...state.writer,
                provider: 'gemini' as WriterProvider,
                model: 'gemini-2.5-flash-preview-05-20',
                endpoint: '',
                maxContextTokens: 1_000_000,
              },
              // TTS: Gemini (already default)
              tts: {
                ...state.tts,
                model: 'gemini-2.5-flash-preview-tts',
              },
              // ASR: Gemini
              asr: {
                ...state.asr,
                model: 'gemini-2.5-flash-lite',
              },
            };
          }
          // 'custom' — don't change anything, user configures manually
          return { providerPreset: preset };
        }),

      resetSettings: () =>
        set({
          ...DEFAULT_IMAGE_SETTINGS,
          providerPreset: 'antigravity' as ProviderPreset,
          googleApiKey: '',
          geminiImageModel: 'gemini-3.1-flash-image-preview',
          defaultImageStyle: DEFAULT_IMAGE_STYLE,
          tts: { ...DEFAULT_TTS },
          writer: { ...DEFAULT_WRITER },
          asr: { ...DEFAULT_ASR },
        }),
    }),
    {
      name: 'storyweaver-image-gen-settings',
      // Version 20: Gemini 3.5 Transcribe + multi-provider OpenRouter ASR presets + mic sensitivity boost.
      version: 20,
      migrate: (persisted: any, version: number) => {
        if (version < 3 && persisted?.writer) {
          // Auto-upgrade system prompt if it lacks the new relevantEntityTraits
          if (persisted.writer.systemPrompt &&
              !persisted.writer.systemPrompt.includes('relevantEntityTraits')) {
            console.log('[ImageGenStore] Migrating writer prompts to v3 (relevantEntityTraits & stateChanges)');
            persisted.writer.systemPrompt = DEFAULT_WRITER_SYSTEM_PROMPT;
            persisted.writer.instruction = DEFAULT_WRITER_INSTRUCTION;
          }
        }
        if (version < 4 && persisted?.writer) {
          // Add maxContextTokens if missing (default 500K for generous context)
          if (persisted.writer.maxContextTokens == null) {
            persisted.writer.maxContextTokens = 500_000;
            console.log('[ImageGenStore] Migrating to v4: added maxContextTokens = 500K');
          }
        }
        if (version < 5 && persisted?.writer) {
          // Upgrade system prompt to include rule 9b (reference image check)
          // and the improved generateEntityImages field guidance.
          if (persisted.writer.systemPrompt &&
              !persisted.writer.systemPrompt.includes('REFERENCE IMAGE CHECK')) {
            console.log('[ImageGenStore] Migrating to v5: adding reference image check rule (9b)');
            persisted.writer.systemPrompt = DEFAULT_WRITER_SYSTEM_PROMPT;
          }
        }
        if (version < 6 && persisted?.writer) {
          // Upgrade prompts to include narrativeTensionAnalysis, floatingGoals,
          // entity profile growth, user-uploaded images, rich entity profiles.
          if (persisted.writer.systemPrompt &&
              !persisted.writer.systemPrompt.includes('narrativeTensionAnalysis')) {
            console.log('[ImageGenStore] Migrating to v6: adding narrativeTensionAnalysis, floatingGoals, entity profile growth, user-uploaded images');
            persisted.writer.systemPrompt = DEFAULT_WRITER_SYSTEM_PROMPT;
            persisted.writer.instruction = DEFAULT_WRITER_INSTRUCTION;
          }
        }
        if (version < 7) {
          // Add providerPreset field. Infer from existing configuration:
          // - If endpoint is HyprLab, set to 'hyprlab'
          // - If image provider is 'gemini', set to 'gemini'
          // - Otherwise, default to 'custom'
          if (!persisted.providerPreset) {
            if (persisted.endpoint?.includes('hyprlab.io') || persisted.writer?.endpoint?.includes('hyprlab.io')) {
              persisted.providerPreset = 'hyprlab';
            } else if (persisted.provider === 'gemini') {
              persisted.providerPreset = 'gemini';
            } else {
              persisted.providerPreset = 'custom';
            }
            console.log(`[ImageGenStore] Migrating to v7: providerPreset = '${persisted.providerPreset}'`);
          }
        }
        if (version < 8 && persisted?.writer) {
          // Upgrade system prompt to include characterMindStates and curiosityFacts
          if (persisted.writer.systemPrompt &&
              !persisted.writer.systemPrompt.includes('characterMindStates')) {
            console.log('[ImageGenStore] Migrating to v8: adding characterMindStates & curiosityFacts to system prompt');
            persisted.writer.systemPrompt = DEFAULT_WRITER_SYSTEM_PROMPT;
            persisted.writer.instruction = DEFAULT_WRITER_INSTRUCTION;
          }
        }
        if (version < 9 && persisted?.writer) {
          // Add PLAYER CHARACTER AGENCY rule to system prompt
          if (persisted.writer.systemPrompt &&
              !persisted.writer.systemPrompt.includes('PLAYER CHARACTER AGENCY')) {
            console.log('[ImageGenStore] Migrating to v9: adding player character agency rule');
            persisted.writer.systemPrompt = DEFAULT_WRITER_SYSTEM_PROMPT;
            persisted.writer.instruction = DEFAULT_WRITER_INSTRUCTION;
          }
        }
        if (version < 10) {
          if (persisted?.writer) {
            persisted.writer.provider = 'antigravity';
            persisted.writer.model = 'gemini-helium-medium';
            persisted.writer.systemPrompt = DEFAULT_WRITER_SYSTEM_PROMPT;
            persisted.writer.instruction = DEFAULT_WRITER_INSTRUCTION;
          }
          if (persisted?.tts) {
            persisted.tts.enabled = true;
            persisted.tts.model = 'google/gemini-3.8-flash-lite-tts';
          }
          if (persisted?.asr) {
            persisted.asr.model = 'google/gemini-3.1-flash-lite';
          }
          persisted.provider = 'antigravity';
          persisted.model = 'nano-banana-3';
          persisted.providerPreset = 'antigravity';
        }
        if (version < 11) {
          if (persisted?.writer) {
            persisted.writer.systemPrompt = DEFAULT_WRITER_SYSTEM_PROMPT;
          }
          persisted.defaultImageStyle = 'ultra-photorealistic 35mm theatrical cinema still shot on ARRI Alexa, Kodak Vision3 film grain, rich motivated cinematic lighting, shallow anamorphic depth of field, authentic skin texture and raw candid realism — never cartoon, anime, CGI, or airbrushed plastic';
        }
        if (version < 12) {
          if (persisted?.writer) {
            persisted.writer.systemPrompt = DEFAULT_WRITER_SYSTEM_PROMPT;
            persisted.writer.instruction = DEFAULT_WRITER_INSTRUCTION;
          }
        }
        if (version < 13) {
          if (persisted?.writer) {
            persisted.writer.systemPrompt = DEFAULT_WRITER_SYSTEM_PROMPT;
          }
          if (persisted?.tts && (!persisted.tts.voice || persisted.tts.voice === 'Zephyr')) {
            persisted.tts.voice = 'Schedar';
          }
        }
        if (version < 14) {
          if (persisted?.writer) {
            persisted.writer.systemPrompt = DEFAULT_WRITER_SYSTEM_PROMPT;
            persisted.writer.instruction = DEFAULT_WRITER_INSTRUCTION;
          }
        }
        if (version < 15) {
          persisted.provider = 'openrouter';
          persisted.model = 'google/gemini-3.1-flash-lite-image';
          persisted.defaultImageStyle = DEFAULT_IMAGE_STYLE;
          if (persisted?.writer) {
            persisted.writer.systemPrompt = DEFAULT_WRITER_SYSTEM_PROMPT;
          }
        }
        if (version < 16) {
          if (persisted?.writer) {
            persisted.writer.systemPrompt = DEFAULT_WRITER_SYSTEM_PROMPT;
          }
        }
        if (version < 17) {
          if (persisted?.writer) {
            persisted.writer.systemPrompt = DEFAULT_WRITER_SYSTEM_PROMPT;
            persisted.writer.instruction = DEFAULT_WRITER_INSTRUCTION;
          }
        }
        if (version < 18) {
          persisted.asr = {
            enabled: persisted?.asr?.enabled ?? true,
            provider: persisted?.asr?.provider || 'openrouter',
            model:
              !persisted?.asr?.model || persisted.asr.model === 'google/gemini-3.1-flash-lite'
                ? 'x-ai/grok-stt-2.0'
                : persisted.asr.model,
            apiKey: persisted?.asr?.apiKey || '',
            deviceId: persisted?.asr?.deviceId || '',
          };
        }
        if (version < 19) {
          if (persisted?.writer) {
            persisted.writer.systemPrompt = DEFAULT_WRITER_SYSTEM_PROMPT;
            persisted.writer.instruction = DEFAULT_WRITER_INSTRUCTION;
          }
        }
        if (version < 20) {
          persisted.asr = {
            enabled: persisted?.asr?.enabled ?? true,
            provider: persisted?.asr?.provider || 'openrouter',
            model:
              !persisted?.asr?.model || persisted.asr.model === 'x-ai/grok-stt-2.0'
                ? 'google/gemini-3.5-transcribe'
                : persisted.asr.model,
            apiKey: persisted?.asr?.apiKey || '',
            deviceId: persisted?.asr?.deviceId || '',
            sensitivity: persisted?.asr?.sensitivity ?? 1.8,
          };
        }
        return persisted;
      },
    }
  )
);

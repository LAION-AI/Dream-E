/**
 * =============================================================================
 * GEMINI FLASH TTS VOICE CATALOG & AGE/GENDER SMART MATCHER
 * =============================================================================
 *
 * Central catalog of Gemini 2.5 / 3.8 Flash TTS prebuilt voices with verified
 * gender, age bracket, and vocal tone metadata. Used by:
 *   - ttsService.ts (automatic narrator + age/gender-matched character voices)
 *   - EntityManager.tsx (per-character voice selector + preview)
 *   - ReferenceApprovalOverlay.tsx (1-tap per-character voice selector in Play Mode)
 *   - AISettingsModal.tsx (narrator voice selector + preview)
 *
 * =============================================================================
 */

import type { Entity } from '@/types';

export type VoiceGender = 'female' | 'male';
export type VoiceAge = 'young' | 'adult' | 'mature';

export interface GeminiVoiceInfo {
  name: string;
  gender: VoiceGender;
  age: VoiceAge;
  tone: string;
  label: string;
}

export const DEFAULT_NARRATOR_VOICE = 'Schedar';

export const GEMINI_VOICE_CATALOG: GeminiVoiceInfo[] = [
  // ── Female Voices ──────────────────────────────────────────────
  { name: 'Leda', gender: 'female', age: 'young', tone: 'Youthful & bright', label: 'Leda — Female · Young (Youthful, bright)' },
  { name: 'Laomedeia', gender: 'female', age: 'young', tone: 'Upbeat & lively', label: 'Laomedeia — Female · Young (Upbeat, lively)' },
  { name: 'Kore', gender: 'female', age: 'young', tone: 'Crisp & firm', label: 'Kore — Female · Young/Adult (Crisp, firm)' },
  { name: 'Aoede', gender: 'female', age: 'adult', tone: 'Warm & expressive', label: 'Aoede — Female · Adult (Warm, expressive)' },
  { name: 'Despina', gender: 'female', age: 'adult', tone: 'Smooth & velvety', label: 'Despina — Female · Adult (Smooth, velvety)' },
  { name: 'Callirrhoe', gender: 'female', age: 'adult', tone: 'Easy-going & warm', label: 'Callirrhoe — Female · Adult (Easy-going, warm)' },
  { name: 'Zephyr', gender: 'female', age: 'adult', tone: 'Bright & clear', label: 'Zephyr — Female · Adult (Bright, clear)' },
  { name: 'Sulafat', gender: 'female', age: 'adult', tone: 'Warm & rich', label: 'Sulafat — Female · Adult (Warm, rich)' },
  { name: 'Achernar', gender: 'female', age: 'adult', tone: 'Soft & gentle', label: 'Achernar — Female · Adult (Soft, gentle)' },
  { name: 'Pulcherrima', gender: 'female', age: 'adult', tone: 'Forward & poised', label: 'Pulcherrima — Female · Adult (Forward, poised)' },
  { name: 'Erinome', gender: 'female', age: 'mature', tone: 'Clear & composed', label: 'Erinome — Female · Mature (Clear, composed)' },
  { name: 'Autonoe', gender: 'female', age: 'mature', tone: 'Confident & sharp', label: 'Autonoe — Female · Mature (Confident, sharp)' },
  { name: 'Gacrux', gender: 'female', age: 'mature', tone: 'Grounded & mature', label: 'Gacrux — Female · Mature (Grounded, mature)' },
  { name: 'Vindemiatrix', gender: 'female', age: 'mature', tone: 'Calm & refined', label: 'Vindemiatrix — Female · Mature (Calm, refined)' },

  // ── Male Voices ────────────────────────────────────────────────
  { name: 'Puck', gender: 'male', age: 'young', tone: 'Youthful & playful', label: 'Puck — Male · Teen/Young (Youthful, playful)' },
  { name: 'Achird', gender: 'male', age: 'young', tone: 'Friendly & young', label: 'Achird — Male · Young (Friendly, young)' },
  { name: 'Fenrir', gender: 'male', age: 'young', tone: 'Energetic & intense', label: 'Fenrir — Male · Young/Adult (Energetic, intense)' },
  { name: 'Sadachbia', gender: 'male', age: 'young', tone: 'Lively & agile', label: 'Sadachbia — Male · Young/Adult (Lively, agile)' },
  { name: 'Algieba', gender: 'male', age: 'adult', tone: 'Smooth & charismatic', label: 'Algieba — Male · Adult (Smooth, charismatic)' },
  { name: 'Alnilam', gender: 'male', age: 'adult', tone: 'Firm & crisp', label: 'Alnilam — Male · Adult (Firm, crisp)' },
  { name: 'Umbriel', gender: 'male', age: 'adult', tone: 'Relaxed & easy-going', label: 'Umbriel — Male · Adult (Relaxed, easy-going)' },
  { name: 'Enceladus', gender: 'male', age: 'adult', tone: 'Intimate & raspy', label: 'Enceladus — Male · Adult (Intimate, raspy)' },
  { name: 'Zubenelgenubi', gender: 'male', age: 'adult', tone: 'Casual & grounded', label: 'Zubenelgenubi — Male · Adult (Casual, grounded)' },
  { name: 'Schedar', gender: 'male', age: 'adult', tone: 'Even & steady (Narrator)', label: 'Schedar — Male · Adult (Steady narrator)' },
  { name: 'Charon', gender: 'male', age: 'mature', tone: 'Deep & grounded', label: 'Charon — Male · Mature (Deep, grounded)' },
  { name: 'Orus', gender: 'male', age: 'mature', tone: 'Firm & authoritative', label: 'Orus — Male · Mature (Firm, authoritative)' },
  { name: 'Iapetus', gender: 'male', age: 'mature', tone: 'Steady & older', label: 'Iapetus — Male · Mature (Steady, older)' },
  { name: 'Algenib', gender: 'male', age: 'mature', tone: 'Gravelly & rugged', label: 'Algenib — Male · Mature (Gravelly, rugged)' },
  { name: 'Rasalgethi', gender: 'male', age: 'mature', tone: 'Composed & dry', label: 'Rasalgethi — Male · Mature (Composed, dry)' },
  { name: 'Sadaltager', gender: 'male', age: 'mature', tone: 'Articulate & polished', label: 'Sadaltager — Male · Mature (Articulate, polished)' },
];

export const GEMINI_VOICE_MAP = new Map<string, GeminiVoiceInfo>(
  GEMINI_VOICE_CATALOG.map((v) => [v.name.toLowerCase(), v])
);

export const GEMINI_VOICE_NAMES = GEMINI_VOICE_CATALOG.map((v) => v.name);

function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/**
 * Infer gender ('female' | 'male' | null) from an entity's profile, pronouns,
 * description, summary, and name.
 */
export function inferEntityGender(entity?: Entity | null, fallbackName = ''): VoiceGender | null {
  const prof = (entity?.profile || {}) as Record<string, unknown>;
  const explicitGender = String(prof.gender || prof.sex || prof.pronouns || '').toLowerCase();
  if (/\b(female|woman|girl|she|her|hers|f)\b/.test(explicitGender)) return 'female';
  if (/\b(male|man|boy|he|him|his|m)\b/.test(explicitGender)) return 'male';

  const text = [
    entity?.name || fallbackName,
    entity?.summary || '',
    entity?.description || '',
    String(prof.appearance || ''),
    String(prof.identity || ''),
    String(prof.role || ''),
  ]
    .join(' ')
    .toLowerCase();

  let fScore = 0;
  let mScore = 0;

  if (/\bshe\/her\b|\bher\/hers\b/.test(text)) fScore += 8;
  if (/\bhe\/him\b|\bhim\/his\b/.test(text)) mScore += 8;

  const fMatches = text.match(/\b(woman|girl|female|she|her|hers|herself|wife|ex-wife|mother|mom|sister|daughter|actress|waitress|lady|madam|frau|mädchen|sie)\b/g);
  const mMatches = text.match(/\b(man|boy|male|he|him|his|himself|husband|father|dad|brother|son|bartender|gentleman|guy|sir|mr\.|mann|junge)\b/g);
  fScore += fMatches ? fMatches.length : 0;
  mScore += mMatches ? mMatches.length : 0;

  // Common first-name fallback if still tied
  const first = (entity?.name || fallbackName).trim().split(/\s+/)[0]?.toLowerCase() || '';
  if (fScore === mScore && first) {
    if (/(brittany|britney|nadia|nadya|claire|paula|emily|anna|elena|maria|sofia|sophia|sophie|sarah|lisa|kate|katie|katherine|julia|laura|lauren|emma|olivia|chloe|nina|olga|vera|daria|marta|lena|hannah|rachel|maya|diana|eva|jessica|ashley|megan|amanda|samantha|nicole|stephanie|jennifer|victoria|natalie|rebecca|elizabeth|caroline|charlotte|grace|abigail|madison|amber|vanessa|valerie|monica|veronica|tiffany|courtney|melissa|michelle|danielle|heather|alyssa|kayla|brianna|allison|audrey|lily|zoe|zoey|mia|ava|ella|clara|alice|nora|lucy|anya|katya|natasha|svetlana|irina|marina|alisa|helen|susan|karen|linda|patricia|catherine|christine|christina|elisa|elise|fiona|freya|gabriella|gemma|hannah|isabella|isabelle|jade|jasmine|jenna|jill|joanna|josephine|joyce|karen|kaylee|kelly|kendra|kimberly|kirsten|kristen|kylie|leah|lillian|lydia|madeleine|maggie|margaret|molly|naomi|paige|penelope|phoebe|rachel|ruby|sabrina|sara|savannah|scarlett|selena|shannon|sienna|stella|sydney|tara|tessa|tracy|violet|wendy)$/.test(first)) {
      fScore += 3;
    } else if (/(frank|gabe|greg|devon|kevin|john|mark|paul|david|michael|alex|daniel|james|robert|peter|thomas|lukas|lucas|max|ben|benjamin|sam|samuel|jack|eric|adam|leo|victor|ivan|sergei|karl|carl|marcus|ethan|noah|liam|mason|logan|oliver|elijah|william|henry|sebastian|owen|caleb|ryan|nathan|dylan|connor|aaron|charles|anthony|matthew|andrew|joshua|christopher|jonathan|nicholas|brandon|justin|tyler|kyle|zachary|brian|jason|jeffrey|scott|stephen|patrick|sean|derek|trevor|blake|chad|brad|troy|craig|keith|bruce|wayne|martin|christian|stefan|jan|tim|tom|tobias|florian|felix|philipp|niklas|moritz|jonas|julian|david|fabian)$/.test(first)) {
      mScore += 3;
    }
  }

  if (fScore > mScore) return 'female';
  if (mScore > fScore) return 'male';
  return null;
}

/**
 * Infer age bracket ('young' | 'adult' | 'mature') from an entity's profile or description.
 */
export function inferEntityAge(entity?: Entity | null): VoiceAge {
  const prof = (entity?.profile || {}) as Record<string, unknown>;
  const rawAge = prof.age;
  let numAge: number | null = null;

  if (typeof rawAge === 'number' && rawAge > 0) {
    numAge = rawAge;
  } else if (typeof rawAge === 'string') {
    const m = rawAge.match(/\d{1,3}/);
    if (m) numAge = Number(m[0]);
  }

  if (numAge === null) {
    const text = `${entity?.summary || ''} ${(entity?.description || '').slice(0, 300)}`;
    const m = text.match(/\((\d{2})\b|\b(\d{2})[- ]year[- ]old\b|\bage[:\s]+(\d{2})\b/i);
    if (m) numAge = Number(m[1] || m[2] || m[3]);
  }

  if (numAge !== null && numAge > 0) {
    if (numAge <= 25) return 'young';
    if (numAge >= 46) return 'mature';
    return 'adult';
  }

  const lower = `${entity?.summary || ''} ${entity?.description || ''}`.toLowerCase();
  if (/\b(teen|teenager|high school|youth|young|twenties|early 20s|student|kid|boy|girl)\b/.test(lower)) {
    return 'young';
  }
  if (/\b(elder|elderly|older|grey-haired|gray-haired|silver-haired|fifties|sixties|seventies|veteran|weary|middle-aged|ancient)\b/.test(lower)) {
    return 'mature';
  }
  return 'adult';
}

/**
 * Pick an age- and gender-matched Gemini TTS voice for a character.
 * Always avoids colliding with the narrator voice and prefers voices not yet
 * used by other characters in the project.
 */
export function pickVoiceForCharacter(
  entity: Entity | null | undefined,
  speakerName: string,
  narratorVoice: string,
  allEntities: Entity[] = []
): string {
  // 1. Respect explicit user/AI-assigned valid voice on the entity
  if (entity?.ttsVoice) {
    const valid = GEMINI_VOICE_MAP.get(entity.ttsVoice.trim().toLowerCase());
    if (valid) return valid.name;
  }

  const gender = inferEntityGender(entity, speakerName);
  const age = inferEntityAge(entity);

  const narrLower = (narratorVoice || DEFAULT_NARRATOR_VOICE).toLowerCase();
  const usedByOthers = new Set(
    allEntities
      .filter((e) => e.id !== entity?.id && e.ttsVoice)
      .map((e) => e.ttsVoice!.toLowerCase())
  );

  // Filter candidates by gender + age, excluding narrator voice
  let candidates = GEMINI_VOICE_CATALOG.filter((v) => v.name.toLowerCase() !== narrLower);
  if (gender) {
    const byGender = candidates.filter((v) => v.gender === gender);
    if (byGender.length > 0) candidates = byGender;
  }

  const byAge = candidates.filter((v) => v.age === age);
  const pool = byAge.length > 0 ? byAge : candidates;

  // Prefer voices not already taken by another character
  const unused = pool.filter((v) => !usedByOthers.has(v.name.toLowerCase()));
  const finalPool = unused.length > 0 ? unused : pool;

  const key = (entity?.id || speakerName || 'character').toLowerCase();
  return finalPool[hashString(key) % finalPool.length]?.name || (gender === 'female' ? 'Aoede' : 'Charon');
}

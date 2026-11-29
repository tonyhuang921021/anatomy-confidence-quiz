import type { Question } from '@/types/quiz';
import type { OpenAIUserInput } from '@/lib/openai';
type Slot = { label: string; path: string; };
type Loaded = { label: string; url: string; };
export function questionMedia(question: Question): { slots: Slot[]; necessary: boolean; invalid: boolean; options: Question['options']; };
export function loadOfficialImages(slots: Slot[], request?: typeof fetch): Promise<Loaded[] | null>;
export function officialImageInput(prompt: string, images: Loaded[], necessary: boolean): OpenAIUserInput[];
export function officialDraft(text: string, necessary: boolean): string;

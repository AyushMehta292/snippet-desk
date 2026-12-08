import { normalizeSnippetBody } from "./validators";

export const MAX_TYPING_BODY = 200_000;

// Validates text sent straight to the extension (for example unsaved edits). It follows the same rules as
// saved snippet bodies: line endings are normalised, 1 to 200,000 characters, and no NUL characters.
export function parseTypingBody(input: unknown): { value: string } | { error: string } {
  if (typeof input !== "string") return { error: "Text to type must be a string." };
  if (input.includes("\u0000")) return { error: "Text can’t contain NUL (\\u0000) characters." };
  const body = normalizeSnippetBody(input);
  if (body.length < 1 || body.length > MAX_TYPING_BODY) {
    return { error: "Text to type is required and must stay under 200,000 characters." };
  }
  return { value: body };
}

// FNV-1a (32-bit). Not cryptographic — this only detects that a message's text changed,
// so speed and determinism matter, collision resistance against an adversary does not.
export function computeHash(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(36);
}

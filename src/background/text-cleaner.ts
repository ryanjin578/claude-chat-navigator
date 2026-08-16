// Strips packaging off message text so what gets embedded is what the message means.
// Runs before chunker.ts; pure string in, string out.

// The phrases that count as filler. Each matches only at the start of the text and only when it
// ends at punctuation — that punctuation is what makes a phrase detachable, and without it
// "Great question about X" is filler and loses its subject. Every alternative is
// spelled out so a match can never reach past the phrase.
const fillerPhrasePatterns: readonly RegExp[] = [
	/^\s*(?:that['’]s a )?(?:great|good|excellent|interesting) question[!.:,]\s*/i,
	/^\s*(?:great|good|nice) catch[!.:,]\s*/i,
	/^\s*sure,? i can help(?: with that)?[!.:]\s*/i,
	/^\s*sure thing[!.:,]\s*/i,
	/^\s*i(?:['’]d| would) be happy to help(?: with that)?[!.:]\s*/i,
	/^\s*happy to help[!.:]\s*/i,
	/^\s*i can (?:definitely |certainly )?help(?: you)? with that[!.:]\s*/i,
	/^\s*let me (?:explain|clarify)(?: that)?[!.:]\s*/i,
	/^\s*let me break (?:this|that|it) down(?: for you)?[!.:]\s*/i,
	/^\s*let me walk you through(?: this| that| it)?[!.:]\s*/i,
	/^\s*here['’]s how it works[!.:]\s*/i,
	/^\s*here['’]s what(?:['’]s| is) (?:happening|going on)(?: here)?[!.:]\s*/i,
	/^\s*you['’]re absolutely right[!.:,]\s*/i,
	/^\s*i apologize for the confusion[!.:]\s*/i,
	/^\s*my apologies(?: for that| for the confusion)?[!.:]\s*/i,
	/^\s*sorry about that[!.:]\s*/i,
];

// Removes filler from the front of the text, including stacked phrases
export function stripFillerPhrases(text: string): string {
	let strippedText: string = text;
	let previous: string = strippedText;

	do {
		previous = strippedText;
		for (const pattern of fillerPhrasePatterns) {
			strippedText = strippedText.replace(pattern, "");
		}
	} while (strippedText !== previous);

	return strippedText;
}

// Makes whitespace consistent without changing structure. Every newline in the middle survives
// because chunker splits on the blank line between paragraphs.
export function normalizeWhitespace(text: string): string {
	return text
		.replace(/[ \t\u00a0]+/g, " ") // covers spaces, tabs, and nbsps
		.replace(/\r/g, "") // covers carriage return
		.replace(/ +\n/g, "\n") // covers trailing spaces before newline
		.replace(/\n{3,}/g, "\n\n") // covers 3 or more newlines
		.trim();
}

// The entry point: one message's raw text in, the text that actually gets embedded out. Whitespace
// is normalised first so the filler patterns only ever meet ordinary spaces — a &nbsp; inside
// "Great question" defeats them otherwise. Returns "" when a message is nothing but filler.
export function cleanText(text: string): string {
	return stripFillerPhrases(normalizeWhitespace(text));
}

// commit

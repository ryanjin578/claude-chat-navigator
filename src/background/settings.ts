import { ApiKeyError } from "../shared/errors";
import type { Settings } from "../shared/types";

// SECURITY: the single door to the API key and user settings in chrome.storage.local. Options,
// onboarding, and voyage-client all read and write them through these functions and never touch
// storage themselves, which is what keeps the key's read/write sites countable on one hand.
// (analytics.ts owns a separate key in the same namespace for its event buffer; it never reads or
// writes the two this module owns, and the key's door is still only here.)
// chrome.storage.sync is never used anywhere in the extension — it replicates to Google's servers.

const API_KEY_STORAGE_KEY = "voyageApiKey";
const SETTINGS_STORAGE_KEY = "settings";
const FIRST_RUN_STORAGE_KEY = "firstRunComplete";

// The settings a fresh install starts with, and the fallback every field of a stored blob is
// checked against. Sole owner of the "off by default or on by default" answer.
export function getDefaultSettings(): Settings {
	return { enabled: true };
}

// Reads the whole Settings object, filling any field that is missing or the wrong type from
// getDefaultSettings(). Storage is a trust boundary: a blob written by an older version can be
// partial or stale, so a field is used only once its type is confirmed, never because it is there.
export async function getSettings(): Promise<Settings> {
	const defaults = getDefaultSettings();
	const stored = (await chrome.storage.local.get(SETTINGS_STORAGE_KEY))[
		SETTINGS_STORAGE_KEY
	];

	if (typeof stored !== "object" || stored === null) return defaults;

	return {
		enabled:
			"enabled" in stored && typeof stored.enabled === "boolean"
				? stored.enabled
				: defaults.enabled,
	};
}

// Writes one setting, leaving the rest as they are. Settings live in a single stored blob, so this
// is a read-modify-write, not a partial write. The generic pairs key with its own value type,
// matching the updateSetting message variant the router forwards from the options page.
export async function updateSetting<K extends keyof Settings>(
	key: K,
	value: Settings[K],
): Promise<void> {
	const settings = await getSettings();

	await chrome.storage.local.set({
		[SETTINGS_STORAGE_KEY]: { ...settings, [key]: value },
	});
}

// SECURITY: one of only two functions that touch the API key.
// Returns the stored Voyage API key, or null when the user has not set one. Null is an expected
// absence — a fresh install before onboarding — and the caller branches on it rather than treating
// it as failure. Never log the return value.
export async function getApiKey(): Promise<string | null> {
	const stored = (await chrome.storage.local.get(API_KEY_STORAGE_KEY))[
		API_KEY_STORAGE_KEY
	];

	return typeof stored === "string" && stored !== "" ? stored : null;
}

// SECURITY: the only writer of the API key.
// Trims the key and stores it, throwing ApiKeyError if what is left is empty. This is a shape
// guard only: whether the key actually works is voyage-client.validateApiKey's answer, which the
// caller (options, onboarding) gets before calling here. Never log the argument.
export async function setApiKey(key: string): Promise<void> {
	const trimmed = key.trim();

	if (trimmed === "") throw new ApiKeyError("API key is empty");

	await chrome.storage.local.set({ [API_KEY_STORAGE_KEY]: trimmed });
}

// SECURITY: erases the API key along with everything else.
// Clears the whole chrome.storage.local namespace, so the next getSettings() reads defaults and the
// next getApiKey() reads null. That is wider than this module's own three keys — analytics' event
// buffer goes too, which is the ratified factory-reset behaviour, not an accident. This is the
// storage half of the options page's resetEverything; clearIndex must not call it, since that path
// keeps the key.
export async function clearAllSettings(): Promise<void> {
	await chrome.storage.local.clear();
}

// True until markFirstRunComplete has run. Decides whether an install opens the onboarding wizard,
// so it must read false only after the flag is actually written, never on a storage failure.
export async function isFirstRun(): Promise<boolean> {
	const stored = (await chrome.storage.local.get(FIRST_RUN_STORAGE_KEY))[
		FIRST_RUN_STORAGE_KEY
	];

	return stored !== true;
}

// Records that onboarding has been seen, so the wizard does not reappear on the next startup.
export async function markFirstRunComplete(): Promise<void> {
	await chrome.storage.local.set({ [FIRST_RUN_STORAGE_KEY]: true });
}

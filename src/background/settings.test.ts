import { beforeEach, expect, test } from "vitest";
import { ApiKeyError } from "../shared/errors";
import {
	clearAllSettings,
	getApiKey,
	getDefaultSettings,
	getSettings,
	isFirstRun,
	markFirstRunComplete,
	setApiKey,
	updateSetting,
} from "./settings";

// chrome.storage.local does not exist in Node, so the tests supply one: a Map behind the four
// methods settings.ts uses. Only `local` is defined — a module that reached for `chrome.storage.sync`
// would throw here rather than pass quietly.
function installStorageFake(): Map<string, unknown> {
	const stored = new Map<string, unknown>();

	const local = {
		async get(
			keys?: string | string[] | null,
		): Promise<Record<string, unknown>> {
			const wanted =
				keys === undefined || keys === null
					? [...stored.keys()]
					: typeof keys === "string"
						? [keys]
						: keys;

			const found: Record<string, unknown> = {};
			for (const key of wanted) {
				if (stored.has(key)) found[key] = stored.get(key);
			}
			return found;
		},
		async set(items: Record<string, unknown>): Promise<void> {
			for (const [key, value] of Object.entries(items)) stored.set(key, value);
		},
		async remove(keys: string | string[]): Promise<void> {
			for (const key of typeof keys === "string" ? [keys] : keys) {
				stored.delete(key);
			}
		},
		async clear(): Promise<void> {
			stored.clear();
		},
	};

	(globalThis as { chrome?: unknown }).chrome = { storage: { local } };

	return stored;
}

let stored: Map<string, unknown>;

beforeEach(() => {
	stored = installStorageFake();
});

const API_KEY = "pa-not-a-real-key-0000000000";

test("getSettings on empty storage returns the defaults", async () => {
	expect(await getSettings()).toEqual(getDefaultSettings());
});

// One test per field of Settings. `enabled` is the only one today; a new field needs its own.
test("updateSetting round-trips enabled", async () => {
	const flipped = !getDefaultSettings().enabled;

	await updateSetting("enabled", flipped);

	expect((await getSettings()).enabled).toBe(flipped);
});

// A blob written by an older version can be missing fields or hold the wrong type. Storage is a
// trust boundary: the bad field falls back, it does not become the live setting.
test("getSettings falls back per field when the stored blob is not a valid Settings", async () => {
	stored.set("settings", { enabled: "yes" });

	expect(await getSettings()).toEqual(getDefaultSettings());
});

// The blob itself, not just a field, can be the wrong shape — an older version could have written
// the bare value rather than an object. Reading a property off that must not throw.
test("getSettings returns the defaults when the stored blob is not an object", async () => {
	stored.set("settings", "enabled");

	expect(await getSettings()).toEqual(getDefaultSettings());
});

test("getApiKey returns null when no key has been set", async () => {
	expect(await getApiKey()).toBeNull();
});

// setApiKey cannot write either of these, but storage is a trust boundary and an older version
// could have. Both must read as "no key" so the caller routes to onboarding rather than sending an
// empty Authorization header to Voyage and getting a 401 back.
test("getApiKey returns null when the stored key is not a usable string", async () => {
	stored.set("voyageApiKey", "");
	expect(await getApiKey()).toBeNull();

	stored.set("voyageApiKey", 12345);
	expect(await getApiKey()).toBeNull();
});

test("getApiKey returns the key exactly as it was written", async () => {
	await setApiKey(API_KEY);

	expect(await getApiKey()).toBe(API_KEY);
});

// ApiKeyError specifically, not any throw — options and onboarding branch on the error class to
// tell "you pasted nothing" apart from a storage failure.
test("setApiKey rejects a key that is empty once trimmed", async () => {
	await expect(setApiKey("   ")).rejects.toThrow(ApiKeyError);
	expect(await getApiKey()).toBeNull();
});

// A key pasted from the Voyage dashboard usually arrives with whitespace attached. Storing it
// unclean puts the whitespace straight into the Authorization header.
test("setApiKey stores the key with surrounding whitespace removed", async () => {
	await setApiKey(`  ${API_KEY}\n`);

	expect(await getApiKey()).toBe(API_KEY);
});

// The key is not a Settings field, and getSettings' result reaches the options page and the
// analytics dashboard. It must not carry the key along with it.
test("getSettings never exposes the API key", async () => {
	await setApiKey(API_KEY);

	expect(JSON.stringify(await getSettings())).not.toContain(API_KEY);
});

test("clearAllSettings restores the defaults", async () => {
	await updateSetting("enabled", !getDefaultSettings().enabled);
	await clearAllSettings();

	expect(await getSettings()).toEqual(getDefaultSettings());
});

// resetEverything is the only path that erases the key, and this is the half that does it. If
// clearAllSettings left the key behind, a factory reset would silently keep it.
test("clearAllSettings erases the API key", async () => {
	await setApiKey(API_KEY);
	await clearAllSettings();

	expect(await getApiKey()).toBeNull();
});

// It clears the whole local namespace rather than removing three named keys, which is only correct
// because this module is the sole writer. The failure mode is deliberate: a settings key added
// later is wiped automatically, where a hand-maintained list would silently outlive the reset.
test("clearAllSettings empties the whole local namespace", async () => {
	stored.set("somethingElse", "written by a module that should not exist");

	await clearAllSettings();

	expect(stored.size).toBe(0);
});

test("isFirstRun is true before onboarding and false after", async () => {
	expect(await isFirstRun()).toBe(true);

	await markFirstRunComplete();

	expect(await isFirstRun()).toBe(false);
});

// The header contract: false only from a flag that was actually written. Anything else in that
// slot means onboarding never ran, and treating it as "done" strands the user with no key and no
// wizard — the one failure here with no way back.
test("isFirstRun stays true when the stored flag is not exactly true", async () => {
	stored.set("firstRunComplete", "true");
	expect(await isFirstRun()).toBe(true);

	stored.set("firstRunComplete", 1);
	expect(await isFirstRun()).toBe(true);
});

test("clearAllSettings resets the first-run flag", async () => {
	await markFirstRunComplete();
	await clearAllSettings();

	expect(await isFirstRun()).toBe(true);
});

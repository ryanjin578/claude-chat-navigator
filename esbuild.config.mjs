import { copyFile } from "node:fs/promises";
import { build, context } from "esbuild";

const options = {
	entryPoints: {
		content: "src/content/index.ts",
		background: "src/background/index.ts",
		"options/options": "src/options/options.ts",
		"onboarding/onboarding": "src/onboarding/onboarding.ts",
	},
	outdir: "dist",
	bundle: true,
	format: "iife",
	platform: "browser",
	target: "es2022",
};

const watch = process.argv.includes("--watch");
const ctx = watch ? await context(options) : null;
if (ctx) {
	await ctx.rebuild();
} else {
	await build(options);
}

// HTML shells are static; esbuild only emits JS/CSS. Watch mode copies them once at startup.
await Promise.all([
	copyFile("manifest.json", "dist/manifest.json"),
	copyFile("src/options/options.html", "dist/options/options.html"),
	copyFile("src/onboarding/onboarding.html", "dist/onboarding/onboarding.html"),
]);

if (ctx) {
	await ctx.watch();
}

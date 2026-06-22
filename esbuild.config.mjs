import { copyFile } from "node:fs/promises";
import { build } from "esbuild";

await build({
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
});

await copyFile("manifest.json", "dist/manifest.json");

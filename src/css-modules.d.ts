// GEN — lets TypeScript accept CSS-module imports; esbuild does the actual bundling.
declare module "*.module.css" {
	const classes: Record<string, string>;
	export default classes;
}

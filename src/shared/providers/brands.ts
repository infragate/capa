// Provider brand data: color + logo per registry id.
// Browser-safe (no Node imports) so the web UI can import it directly.
// Logos live in ./brands/<id>.svg; where each came from is in ./brands/SOURCES.md.
// Providers without an official logo we can ship are left out and get a neutral badge.

import adal from "./brands/adal.svg" with { type: "text" };
import amp from "./brands/amp.svg" with { type: "text" };
import antigravity from "./brands/antigravity.svg" with { type: "text" };
import augment from "./brands/augment.svg" with { type: "text" };
import claudeCode from "./brands/claude-code.svg" with { type: "text" };
import cline from "./brands/cline.svg" with { type: "text" };
import codebuddy from "./brands/codebuddy.svg" with { type: "text" };
import codex from "./brands/codex.svg" with { type: "text" };
import commandCode from "./brands/command-code.svg" with { type: "text" };
import continueDev from "./brands/continue.svg" with { type: "text" };
import crush from "./brands/crush.svg" with { type: "text" };
import cursor from "./brands/cursor.svg" with { type: "text" };
import droid from "./brands/droid.svg" with { type: "text" };
import geminiCli from "./brands/gemini-cli.svg" with { type: "text" };
import githubCopilot from "./brands/github-copilot.svg" with { type: "text" };
import goose from "./brands/goose.svg" with { type: "text" };
import junie from "./brands/junie.svg" with { type: "text" };
import kilo from "./brands/kilo.svg" with { type: "text" };
import kimiCli from "./brands/kimi-cli.svg" with { type: "text" };
import kiroCli from "./brands/kiro-cli.svg" with { type: "text" };
import mcpjam from "./brands/mcpjam.svg" with { type: "text" };
import mistralVibe from "./brands/mistral-vibe.svg" with { type: "text" };
import openclaw from "./brands/openclaw.svg" with { type: "text" };
import opencode from "./brands/opencode.svg" with { type: "text" };
import openhands from "./brands/openhands.svg" with { type: "text" };
import pi from "./brands/pi.svg" with { type: "text" };
import pochi from "./brands/pochi.svg" with { type: "text" };
import qoder from "./brands/qoder.svg" with { type: "text" };
import qwenCode from "./brands/qwen-code.svg" with { type: "text" };
import replit from "./brands/replit.svg" with { type: "text" };
import roo from "./brands/roo.svg" with { type: "text" };
import trae from "./brands/trae.svg" with { type: "text" };
import traeCn from "./brands/trae-cn.svg" with { type: "text" };
import windsurf from "./brands/windsurf.svg" with { type: "text" };
import zencoder from "./brands/zencoder.svg" with { type: "text" };

export interface ProviderBrand {
	/** Primary brand color, `#RRGGBB`. Tints the badge. */
	color: string;
	/** Official SVG logo (markup). */
	icon: string;
	/**
	 * True when the logo is multicolor or a glyph on a tile: drawn exactly as shipped.
	 * Otherwise it's a single-color mark, drawn as a mask tinted with `color`.
	 */
	multicolor?: boolean;
}

export const providerBrands: Record<string, ProviderBrand> = {
	adal: { color: "#FF5898", icon: adal },
	amp: { color: "#13261C", icon: amp, multicolor: true },
	antigravity: { color: "#3186FF", icon: antigravity },
	augment: { color: "#1AA049", icon: augment },
	"claude-code": { color: "#D97757", icon: claudeCode },
	cline: { color: "#18181B", icon: cline },
	codebuddy: { color: "#6C4DFF", icon: codebuddy },
	codex: { color: "#000000", icon: codex },
	"command-code": { color: "#8C4EDD", icon: commandCode, multicolor: true },
	continue: { color: "#000000", icon: continueDev },
	crush: { color: "#6B50FF", icon: crush, multicolor: true },
	cursor: { color: "#000000", icon: cursor },
	droid: { color: "#EE6018", icon: droid },
	"gemini-cli": { color: "#8E75B2", icon: geminiCli },
	"github-copilot": { color: "#000000", icon: githubCopilot },
	goose: { color: "#101010", icon: goose },
	junie: { color: "#48E054", icon: junie },
	kilo: { color: "#FFDD00", icon: kilo },
	"kimi-cli": { color: "#000000", icon: kimiCli },
	"kiro-cli": { color: "#9046FF", icon: kiroCli, multicolor: true },
	mcpjam: { color: "#F2735B", icon: mcpjam, multicolor: true },
	"mistral-vibe": { color: "#FA520F", icon: mistralVibe },
	openclaw: { color: "#FF4D4D", icon: openclaw, multicolor: true },
	opencode: { color: "#000000", icon: opencode },
	openhands: { color: "#FFFF8B", icon: openhands },
	pi: { color: "#4D9ABF", icon: pi, multicolor: true },
	pochi: { color: "#E2C269", icon: pochi },
	qoder: { color: "#4D9C61", icon: qoder, multicolor: true },
	"qwen-code": { color: "#6950EF", icon: qwenCode },
	replit: { color: "#F26207", icon: replit },
	roo: { color: "#000000", icon: roo },
	trae: { color: "#32F08C", icon: trae },
	"trae-cn": { color: "#32F08C", icon: traeCn },
	windsurf: { color: "#0B100F", icon: windsurf },
	zencoder: { color: "#FF4500", icon: zencoder },
};

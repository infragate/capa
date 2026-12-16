# Provider logos

Every logo here is the vendor's own file, or comes from [simple-icons](https://github.com/simple-icons/simple-icons) 16.41.0.
None is drawn or traced by us. Each file went through svgo (metadata, titles and scripts removed), and
`src/shared/providers/__tests__/brands.test.ts` checks that no file has scripts, event handlers or external references.

All product names, logos and brands belong to their owners. capa shows them only to identify the tool a project
is wired to (nominative use). That doesn't imply any endorsement, and capa's MIT license doesn't cover these marks.
Code-repo licenses below cover the file, not the trademark.

Single-color marks get tinted with the brand color, or with the theme's text color when the brand color would be
too faint on the background. Multicolor logos (`multicolor: true` in `brands.ts`) are drawn as shipped.

| Provider | Logo source | Color | Color source | Notes |
|---|---|---|---|---|
| adal | https://sylph.ai/adal-icon-pink.svg | #FF5898 | icon fill | no terms published |
| amp | https://ampcode.com/app-icon.svg ([press kit](https://ampcode.com/press-kit)) | #13261C | app icon background | multicolor |
| antigravity | https://antigravity.google/assets/image/brand/antigravity-icon__one-color.svg ([press](https://antigravity.google/press/)) | #3186FF | primary blue of the full-color icon | Google trademark |
| augment | augment-cosmos-logos.zip `white-nobg.svg` from https://www.augmentcode.com | #1AA049 | `--accent` on augmentcode.com | |
| claude-code | simple-icons `claudecode` | #D97757 | simple-icons | Anthropic trademark |
| cline | simple-icons `cline` | #18181B | simple-icons | |
| codebuddy | simple-icons `codebuddy` | #6C4DFF | simple-icons | Tencent trademark |
| codex | OpenAI-logos.zip `OAI_OpenAI-Blossom_Black.svg` from https://openai.com/brand | #000000 | brand is black/white | OpenAI guidelines: don't alter shape or color (we only render it black or white), no implied endorsement |
| command-code | https://github.com/CommandCodeAI/command-code/blob/main/.github/commandcode/symbols/symbol.svg ([brand](https://commandcode.ai/brand)) | #8C4EDD | "Burple" on the brand page | multicolor; the brand page says to use logomarks as-is, so it's never tinted |
| continue | https://github.com/continuedev/continue/blob/main/docs/logo/light.svg | #000000 | brand is black/white | repo Apache-2.0 |
| crush | https://github.com/charmbracelet/crush/blob/main/internal/oauth/callback/heartbit.svg | #6B50FF | theme-color on crush.charm.land | multicolor; repo FSL-1.1-MIT |
| cursor | simple-icons `cursor` (from https://cursor.com/brand) | #000000 | simple-icons | |
| droid | https://github.com/Factory-AI/factory-zed-extension/blob/main/droid-zed.svg | #EE6018 | `--accent-200` on factory.ai | svgo turned width/height into a viewBox |
| gemini-cli | simple-icons `googlegemini` | #8E75B2 | simple-icons | Google trademark |
| github-copilot | simple-icons `githubcopilot` (Primer Octicons `copilot-24`) | #000000 | simple-icons | Octicons are MIT, Copyright GitHub Inc. |
| goose | https://github.com/aaif-goose/goose/blob/main/documentation/static/img/goose.svg | #101010 | logo fill | repo Apache-2.0 |
| junie | https://resources.jetbrains.com/storage/products/company/brand/logos/Junie_icon.svg | #48E054 | icon fill | JetBrains brand guidelines |
| kilo | https://github.com/Kilo-Org/kilocode/blob/main/packages/kilo-docs/public/img/logo.svg | #FFDD00 | favicon background | repo MIT |
| kimi-cli | simple-icons `kimi` ([branding guide](https://moonshotai.github.io/Branding-Guide)) | #000000 | simple-icons | |
| kiro-cli | https://kiro.dev/icon.svg | #9046FF | icon tile fill | multicolor; AWS trademark |
| mcpjam | https://github.com/MCPJam/inspector/blob/main/mcpjam-inspector/client/public/mcp_jam.svg | #F2735B | logo accent | multicolor; repo Apache-2.0 |
| mistral-vibe | simple-icons `mistralai` | #FA520F | simple-icons | Mistral AI company mark |
| openclaw | https://openclaw.ai/favicon.svg | #FF4D4D | logo gradient | multicolor; repo MIT |
| opencode | simple-icons `opencode` (from the opencode repo's `packages/identity/mark.svg`) | #000000 | simple-icons | |
| openhands | https://www.all-hands.dev/assets/webflow/brand/openhands-logo-mobile-mono.svg | #FFFF8B | `--color-brand-accent` on all-hands.dev | repo MIT |
| pi | https://pi.dev/logo-auto.svg | #4D9ABF | one of the three logo fills | multicolor; repo MIT |
| pochi | https://github.com/TabbyML/pochi/blob/main/packages/vscode/assets/icons/pochi-logo.svg | #E2C269 | docs primary (dark theme) | repo Apache-2.0 |
| qoder | https://qoder.com/favIcon.svg | #4D9C61 | `--color-primary` on qoder.com (dark theme) | multicolor; Alibaba trademark |
| qwen-code | simple-icons `qwen` | #6950EF | simple-icons | Alibaba trademark |
| replit | simple-icons `replit` | #F26207 | simple-icons | |
| roo | https://github.com/RooCodeInc/Roo-Code/blob/main/src/assets/icons/icon.svg | #000000 | brand is black/white | repo Apache-2.0 |
| trae, trae-cn | simple-icons `trae` | #32F08C | simple-icons | ByteDance trademark |
| windsurf | simple-icons `windsurf` ([brand](https://windsurf.com/brand)) | #0B100F | simple-icons | |
| zencoder | Zencoder-Logo-Kit.zip `zencoder-logo-dark.svg` from https://zencoder.ai | #FF4500 | color logo in the kit | |

## No logo (neutral badge)

- **grok**: xAI's brand guidelines say others may not use their marks.
- **mux**: renamed to Xum after a trademark complaint, so the Mux mark is in dispute.
- **iflow-cli**, **kode**, **neovate**: no official SVG published (PNG only, or nothing).

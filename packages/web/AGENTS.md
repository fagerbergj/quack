# packages/web AGENTS.md

Subtree rules for `@quack/web` (adds to root `AGENTS.md`).

## Shared Primitives (`src/ui/index.ts`)

Import shared primitives from `src/ui/index.ts` (or extend `src/ui/` when a pattern repeats across two views). Do not define local `ICON_BTN`, `MENU_ITEM`, button, field, or popup-menu class constants inside extensions.

| Intent | Import from `src/ui/index.ts` |
| --- | --- |
| Page title, lead, back link, header actions | `PageHeader`, `BackLink` |
| Titled section with optional right action | `Section` |
| Elevated surface or divided list container | `Card`, `ListCard` |
| Actions and icon-only buttons | `Button` (`primary` \| `secondary` \| `ghost` \| `danger`, `sm` \| `md`), `IconButton` |
| Overflow `⋯` action menu | `ActionMenu`, `MenuItem`, `MenuDivider` |
| Status pill or uppercase verdict tag | `Badge` (`neutral` \| `accent` \| `info` \| `success` \| `warning` \| `danger` \| `merged`) |
| Exclusive switcher or pressable filter chip | `Segmented`, `ToggleChip` |
| Inputs, dropdowns, auto-growing textareas | `Field`, `Select`, `Textarea` |
| Progress or budget bar | `Meter` (`accent` \| `info` \| `success` \| `warning` \| `danger`) |
| Empty state or undoable delete toast | `EmptyState`, `UndoBanner` |

## Mallard Tokens & Styling

- Use only semantic tokens from `src/index.css` (`canvas`, `surface`, `soft`, `line`, `line-strong`, `ink`, `ink-2`, `muted`, `on-ink`, `accent`, `accent-ink`, `info`/`info-bg`, `success`/`success-bg`, `warning`/`warning-bg`, `danger`/`danger-bg`/`danger-line`, `link`/`link-bg`, `merged`/`merged-bg`, `shadow-card`, `shadow-float`, `shadow-lift`).
- `src/design-system.test.ts` fails on raw hex/rgb/hsl/oklch utility classes, Tailwind numbered stock palettes (`gray-*`, `slate-*`, `blue-*`, `red-*`, etc.), and duplicate `ICON_BTN`/`MENU_ITEM` constants outside `src/ui/`.
- Add new color tokens in `src/index.css` with `light-dark(...)` rather than hardcoding colors in TSX.

## Layout, Targets & Accessibility

- Interactive controls keep `min-h-11` (44px) on touch viewports and `sm:min-h-[34px]` on desktop; use `.focus-ring` for keyboard focus and `.field-grow` for auto-sizing textareas.
- Radii: `rounded-xl` for cards, list containers, and menus; `rounded-[10px]` for buttons, inputs, and chips. Do not put `overflow-hidden` on `ListCard` (it clips `ActionMenu` popups).
- Top-level `Shell` routes pass `desktopOnlyTitle` to `PageHeader` so mobile does not duplicate the shell's title bar; sub-views render a `BackLink` and visible `h1`.
- Use `#/design` in `npm run dev -w @quack/web` to inspect all `src/ui/` primitives across light, dark, and mobile viewports.

## Boundaries

- Core modules under `src/` import extensions only through `src/extensions/index.ts` (`src/boundary.test.ts`).
- `src/ui/` must stay extension-agnostic and never import from `src/extensions/` (`src/design-system.test.ts`).

# packages/web AGENTS.md

Subtree rules for `@quack/web` (adds to root `AGENTS.md`).

## Shared Primitives (`src/ui/index.ts`)

Import shared primitives from `src/ui/index.ts` (or extend `src/ui/` when a pattern repeats across two views). Do not define local `ICON_BTN`, `MENU_ITEM`, button, field, or popup-menu class constants inside extensions.

| Intent | Import from `src/ui/index.ts` |
| --- | --- |
| Page title, lead, back link, header actions | `PageHeader`, `BackLink` |
| Titled section with optional right action | `Section` |
| Elevated surface or divided list container (`22px` cards) | `Card`, `ListCard` |
| Tinted list-row icon/tag tile, collapsible info card, 1-line status strip | `IconTile`, `DisclosureCard`, `StatusStrip` |
| Pill search bar (icon-only submit when needed) & circular filter button | `SearchBar`, `FilterButton`, `FilterChip` |
| Actions and icon-only buttons | `Button` (`primary` \| `secondary` \| `ghost` \| `danger`, `sm` \| `md`), `IconButton` |
| Overflow `⋯` action menu | `ActionMenu`, `MenuItem`, `MenuDivider` |
| Status pill or checkmark mark | `Badge` (`neutral` \| `accent` \| `info` \| `success` \| `warning` \| `danger` \| `merged`), `StatusMark`, `VersionMark` |
| Top tabs, inline switcher, pressable chip, or on/off switch | `TabBar`, `Segmented`, `ToggleChip`, `Switch`, `SwitchRow` |
| Inputs, dropdowns, auto-growing textareas | `Field`, `Select`, `Textarea` |
| Progress or budget bar (avoid inside dense ranking cards) | `Meter` (`accent` \| `info` \| `success` \| `warning` \| `danger`) |
| Empty state or undoable delete toast | `EmptyState`, `UndoBanner` |

## Mallard Tokens & Styling

- Use only semantic tokens from `src/index.css` (`canvas`, `surface`, `soft`, `line`, `line-strong`, `ink`, `ink-2`, `muted`, `on-ink`, `accent`, `accent-ink`, `info`/`info-bg`, `success`/`success-bg`, `warning`/`warning-bg`, `danger`/`danger-bg`/`danger-line`, `link`/`link-bg`, `merged`/`merged-bg`, `shadow-card`, `shadow-float`, `shadow-lift`).
- `tools/design-lint.ts` (run by `npm run sloplint`) fails on raw hex/rgb/hsl/oklch utility classes, opaque `bg-white`, Tailwind stock palettes (`gray-*`, `slate-*`, `blue-*`, `red-*`, etc.), duplicate `ICON_BTN`/`MENU_ITEM` constants outside `src/ui/`, `src/ui/` imports from `src/extensions/`, raw `type="search"` inputs outside `SearchBar`/`SearchFilter`, raw `type="checkbox"`/`type="radio"` inputs outside `ui/Field.tsx`, legacy `rounded-xl shadow-card` surfaces, blue focus rings, and middot-joined (`·`) metadata strings.
- Add new color tokens in `src/index.css` with `light-dark(...)` rather than hardcoding colors in TSX.

## Reference Screens & Product Taste

- Before designing a new view, inspect the reference Mallard Native screens and match their density, rhythm, and restraint: `src/extensions/sleeper/Sleeper.tsx` (collapsible info cards), `src/ArtifactList.tsx` (grouped `22px` list rows with tinted `IconTile`s), and `src/SessionList.tsx` (`SearchFilter` pill bar + calm row hierarchy).
- **One calm visual language:** soft `rounded-[22px]` cards (`Card`, `ListCard`, `DisclosureCard`), `IconTile` row leads, pill `SearchBar` with icon-only submit (never a literal text `"Search"` button), circular ghost `FilterButton`, and `StatusStrip` instead of loud tinted alert boxes.
- **Row & info-card discipline:** default each list row to 1 bold headline + 1 single-fact muted subtitle + 1 right-aligned signal (metric, time, `VersionMark`/`StatusMark` checkmark, or chevron). Never cram multiple facts onto one line with middots (`a · b · c`) — move secondary metadata to a `title` tooltip, drop it, or separate it with real layout slots. Prefer green checkmarks (`StatusMark` / `VersionMark`) over repeated `"Approved"` pills, and icons inside `IconTile` over text labels where a clear icon exists. Never repeat primary boxed buttons, full-width progress bars, or badge rainbows on list rows. Keep deep breakdowns tucked behind `DisclosureCard` or a detail view.
- **Plain-English copy:** summary cards should read immediately without stats jargon (prefer plain win rates or verdicts like `Strong (81%)` over raw `κ`/Elo numbers, and avoid redundant labels or alerts for outcomes already reflected in pass rates). Skip tutorial/filler subtitles, modal blurbs, and obvious field explanations — only add subtext when it states a concrete constraint or behavior the label does not already convey.
- **No stacked navigation:** never stack two underline `TabBar`s vertically — use `Segmented` for secondary/track switches inside a tab.
- **Mobile safety (`390px`):** always put `min-w-0` on flex children that truncate, keep interactive targets at `min-h-11` on touch (`sm:min-h-[34px]` desktop), use `.focus-ring` for keyboard focus and `.field-grow` for auto-sizing textareas.
- Radii: `rounded-[22px]` for `Card`, `ListCard`, and `DisclosureCard`; `rounded-full` for `SearchBar` and `FilterButton`; `rounded-[10px]` for `IconTile`, buttons, inputs, and chips. Do not put `overflow-hidden` on `ListCard` (it clips `ActionMenu` popups).
- Top-level `Shell` routes pass `desktopOnlyTitle` to `PageHeader` (or desktop-only `h1`) so mobile does not duplicate the shell's title bar; sub-views render a `BackLink` and visible `h1`.
- Use `#/design` in `npm run dev -w @quack/web` to inspect all `src/ui/` primitives across light, dark, and mobile viewports.

## Boundaries

- Core modules under `src/` import extensions only through `src/extensions/index.ts` (`src/boundary.test.ts`).
- `src/ui/` must stay extension-agnostic and never import from `src/extensions/` (`tools/design-lint.ts`).

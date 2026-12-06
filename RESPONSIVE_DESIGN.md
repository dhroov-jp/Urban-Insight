# Responsive Design

UrbanInsight keeps its existing Vite, React, Tailwind, and Leaflet architecture. Responsive behavior is added to the existing dashboard and shared map rather than introducing a second application shell or map.

## Device and breakpoint strategy

- **Mobile:** up to 760px. Uses a compact command bar, a five-action bottom navigation, a compact layer selector, and full-screen civic/report dialogs.
- **Tablet:** 761px–1180px. Retains the desktop map layout with narrower side panels and reduced command-bar spacing.
- **Desktop:** above 1180px. Retains the existing command bar, floating quick actions, and side-panel layout.

The breakpoints are CSS layout thresholds, not supported-device limits; layouts remain fluid between and beyond them. Viewport-height sizing uses dynamic viewport units on the map and mobile shell, and the map invalidates its dimensions on resize, orientation changes, visual viewport changes, and container resizes.

## Navigation

- Desktop keeps the existing dashboard module controls and floating shortcuts.
- Tablet keeps all map modules available while reducing panel and header widths.
- Mobile adds Map, Modules, Reports, Saved Places, and UrbanPulse actions in a safe-area-aware bottom bar. The Modules destination opens the existing module selector, which provides access to Regional Matrix, Travel Planner, and the other modules.

## Map and module behavior

- The existing Leaflet map remains the only map implementation. Touch gestures remain enabled, zoom controls are available, and map sizing is refreshed when the viewport or map container changes.
- On mobile, urban layer controls become a compact two-column panel and the location inspector becomes a scrollable top sheet. The legend stays above the panel and yields when an inspector is open.
- Regional Matrix retains its horizontally scrollable comparison table so source, status, and timestamp details are not hidden.
- UrbanPulse uses a full-screen panel on narrow screens. Saved Locations/Alerts and Reports already use full-screen dialogs below their desktop breakpoints; their content remains vertically scrollable.
- Report PDFs continue to use their existing print-page layout rather than the phone viewport.
- Touch controls receive practical minimum heights, inputs use mobile-friendly text sizing, visible focus styles remain available, and reduced-motion preferences are respected.
- Construction, lighting, reservoirs, Regional Matrix, and Reports are loaded as separate frontend chunks when first needed. The reservoir chart bundle is no longer required for the initial dashboard load.

## PWA and offline behavior

PWA/offline support is **not implemented**. The previous manifest link referenced a file that was not present, so the broken link was removed. No service worker or offline API caching was added; provider and civic data continue to require their normal network/backend behavior. Static assets are served by the existing build/deployment setup.

## Verification and limitations

Responsive browser checks cover 360×800, 375×812, 390×844, 430×932, 768×1024, 1024×768, 1366×768, and 1920×1080. Mobile smoke interactions opened Regional Matrix, Travel Planner, Construction, Reservoirs, Lighting, UrbanPulse, Saved Locations, and Reports; dialogs fit the tested 360×800 viewport. These checks measure document width and primary shell/map/navigation bounds but do not replace full device testing, assistive-technology testing, real touch hardware, or end-to-end backend workflows.

The repository does not currently include a browser automation test runner. Existing automated tests cover API and data utilities, not rendered responsive layouts; browser checks were performed in the integrated browser rather than a committed automated suite. Safari/iOS safe-area and keyboard behavior, Android browser installation, and PDF rendering on physical devices still require device-level verification.

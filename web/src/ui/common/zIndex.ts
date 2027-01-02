/**
 * Single-source global z-index stacking ladder for SimMaster Web.
 *
 * ArenaViewport, LiveArenaHud, and desktop ArenaHudRoot intentionally avoid creating
 * intermediate stacking contexts (`z-0` / `z-10` / `z-20`) so all overlays participate
 * in ONE predictable root stacking order:
 *
 *   0       3D canvas (`viewportRef`, auto)
 *   1..2    Freeze canvas (`1`), ejected frame & collision debug (`2`)
 *   8       Penalty screen & respawn card
 *   10..35  Pre-arena layer (`10`), HUD reticle/custom-UI/status/minimap/scoreboard/hint strip/top chrome closed (`35`)
 *   37..39  Non-blocking floating diagnostic windows (`VT13`, `Oscilloscope`, `3D Position Indicators`) — click/drag bring-to-front
 *   40      Top scoreboard editing & masked referee controls
 *   42      Main-menu desktop update banner
 *   44      Control lease takeover banner (fixed, always visible & clear of top chrome buttons)
 *   45      Arena auxiliary & supply modals (`BigMapOverlay`, `SupplyExchangeModals`, `Tab`/`~`/`F12`)
 *   48      Top-bar popovers (`GlobalTopChromeView` open `QuickSim`/`QuickGraphics`, `HudRoomPanel` popover)
 *   50      Blocking modals & fullscreen pages (`PlayerSettingsPanelView`, `SettingsOverlay`, `JoinPasswordModal`, `SplashView`)
 *   60      Non-blocking asset / render progress overlays
 *   65      Mobile fullscreen drawers (`HandheldFrame`) & ray-tracing startup progress
 *   70      `IdentityModal` (above Settings & Handheld drawers)
 *   75      Auto-aim FOV preview canvas (`pointer-events-none`)
 *   90      `TouchLayoutEditor` & `DesktopClientHoverTip`
 *   95      `SettlementOverlay`
 *   120     `DesktopHandoffOverlay`
 *   130     `ToastStack` (strictly above Settlement & DesktopHandoff)
 *   160     `MobileRotationPrompt` (portaled to `document.body`)
 *   200     `PlayerNameUidPopover` (portaled to `document.body` / active `<dialog>`)
 */
export const Z_INDEX = {
  freezeCanvas: 1,
  ejectedFrame: 2,
  penalty: 8,
  preArena: 10,
  hudBase: 20,
  scoreboard: 21,
  underGoldStack: 25,
  controlHintStrip: 30,
  topChromeClosed: 35,
  diagnosticBase: 37,
  diagnosticMax: 39,
  scoreboardEditing: 40,
  desktopUpdateBanner: 42,
  controlLeaseBanner: 44,
  arenaAuxModal: 45,
  topPopover: 48,
  blockingModal: 50,
  progressOverlay: 60,
  handheldDrawer: 65,
  identityModal: 70,
  autoAimFovPreview: 75,
  touchLayoutEditor: 90,
  settlementOverlay: 95,
  desktopHandoff: 120,
  toastStack: 130,
  mobileRotationPrompt: 160,
  uidPopover: 200,
} as const;

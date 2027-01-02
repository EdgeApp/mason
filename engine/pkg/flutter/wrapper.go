package flutter

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

const (
	// innerPollTimeout is the inner driver timeout per poll iteration (ms).
	// Between each poll, we check if Flutter has found the element.
	innerPollTimeout = 1000

	// innerGraceTimeout is the inner driver timeout after Flutter finds the element (ms).
	// Gives the inner driver one last chance — the element might still be painting.
	innerGraceTimeout = 2000

	// defaultFindTimeout is the fallback when no timeout is configured.
	defaultFindTimeout = 17000
)

// FlutterDriver wraps an inner core.Driver and uses the Flutter VM Service
// in parallel to find elements that the inner driver cannot see.
//
// Parallel search: the inner driver polls in 1s increments while Flutter
// continuously searches in a background goroutine. Between each inner driver
// poll, we check if Flutter has found the element. If Flutter finds it, the
// inner driver gets one last 2s chance, then we use Flutter's coordinates.
type FlutterDriver struct {
	inner         core.Driver
	client        *VMServiceClient
	dev           DeviceExecutor
	appID         string
	socketPath    string          // Unix socket path for VM Service forwarding (Android)
	udid          string          // iOS simulator UDID (empty for Android)
	isIOS         bool            // true = iOS reconnection path
	attempted     bool            // true after first discovery attempt (avoids retrying every step)
	lookup        *vmLookup       // the look-up for the VM service in progress, or ended and not yet taken over
	findTimeoutMs int             // current find timeout set by executor (0 = driver default)
	ctx           context.Context // Parent context for element-finding operations (runFlow timeout)
}

// Wrap creates a FlutterDriver that wraps the given inner driver.
// client may be nil — connection will be established lazily on first fallback.
// socketPath is the Unix socket used for adb forward (e.g., /tmp/<serial>-flutter.sock).
func Wrap(inner core.Driver, client *VMServiceClient, dev DeviceExecutor, appID, socketPath string) core.Driver {
	return &FlutterDriver{
		inner:      inner,
		client:     client,
		dev:        dev,
		appID:      appID,
		socketPath: socketPath,
	}
}

// WrapIOS creates a FlutterDriver for iOS simulators.
// client may be nil — connection will be established lazily on first fallback.
// No port forwarding needed — the VM Service listens on localhost directly.
func WrapIOS(inner core.Driver, client *VMServiceClient, udid, appID string) core.Driver {
	return &FlutterDriver{
		inner:  inner,
		client: client,
		appID:  appID,
		udid:   udid,
		isIOS:  true,
	}
}

// Execute runs the step using parallel search: the inner driver polls in 1s increments
// while Flutter continuously searches in a background goroutine. Between each inner
// driver poll, we check if Flutter has found the element. This gives ~1s reaction time
// to whichever side finds the element first.
func (d *FlutterDriver) Execute(step flow.Step) *core.CommandResult {
	// After launchApp, the app restarts — invalidate connection but only
	// re-discover if the previous attempt succeeded (was actually Flutter).
	// If the app was already determined to be non-Flutter, don't retry.
	// maestro-d: a look-up in progress reads the log of before the launch: it ends here,
	// and the next step starts another.
	if _, ok := step.(*flow.LaunchAppStep); ok {
		if d.endConnection() {
			d.attempted = false
		}
		return d.inner.Execute(step)
	}

	// Non-element-finding steps → inner only
	if !isElementFindingStep(step) {
		return d.inner.Execute(step)
	}

	// Count assertions → inner only. The Flutter VM resolves a single element,
	// so the parallel race is meaningless for "exactly N matches" — and its 1s
	// inner poll windows would clamp the count's own polling loop.
	if av, ok := step.(*flow.AssertVisibleStep); ok && av.Count != "" {
		return d.inner.Execute(step)
	}

	sel := extractSelector(step)
	if sel == nil || sel.IsEmpty() || (sel.Text == "" && sel.ID == "") {
		return d.inner.Execute(step)
	}

	// No Flutter available → inner only
	d.takeFinishedLookup()
	if d.client == nil && d.attempted {
		return d.inner.Execute(step)
	}

	// Optional steps: inner driver uses its own optionalFindTimeout internally
	// which ignores SetFindTimeout. Skip parallel loop for these.
	if step.IsOptional() {
		return d.inner.Execute(step)
	}

	effectiveTimeout := d.findTimeoutMs
	if effectiveTimeout <= 0 {
		effectiveTimeout = defaultFindTimeout
	}

	// maestro-d: only the step that began the look-up repeats it, for an app that starts
	// late. One that joins another step's takes its answer: otherwise each
	// step of an app without Flutter could start one more log read.
	joining := d.lookup != nil

	// --- Parallel search: inner driver (1s polls) + Flutter (continuous goroutine) ---

	// Start Flutter polling in background goroutine. maestro-d: searchCtx ends the polling
	// with the step's time; the round in progress then still answers. roundCtx
	// ends that round too, for a step that needs no answer.
	roundCtx, abort := context.WithCancel(d.parentContext())
	defer abort()
	searchCtx, searchCancel := context.WithTimeout(roundCtx, time.Duration(effectiveTimeout)*time.Millisecond)
	defer searchCancel()
	flutterCh := make(chan *flutterSearchResult, 1)
	go d.flutterPollLoop(searchCtx, roundCtx, sel, joining, flutterCh)

	// Inner driver polls in 1s increments, checking Flutter between each
	logger.Debug("Flutter: parallel search (text=%q, id=%q)", sel.Text, sel.ID)
	started := time.Now()
	deadline := started.Add(time.Duration(effectiveTimeout) * time.Millisecond)
	var result *core.CommandResult

	for time.Now().Before(deadline) {
		// Check if parent context (e.g. runFlow timeout) was cancelled
		if err := d.parentContext().Err(); err != nil {
			abort()
			<-flutterCh
			d.inner.SetFindTimeout(d.findTimeoutMs)
			return core.ErrorResult(fmt.Errorf("element %q not found: %w", sel.Describe(), err), "")
		}

		d.inner.SetFindTimeout(innerPollTimeout)
		result = d.inner.Execute(step)

		if result.Success {
			abort()
			<-flutterCh // drain — ensure goroutine exits before next Execute
			d.inner.SetFindTimeout(d.findTimeoutMs)
			return result
		}

		// Non-element-not-found error (network, crash) → stop immediately
		if !isElementNotFoundError(result) {
			abort()
			<-flutterCh
			d.inner.SetFindTimeout(d.findTimeoutMs)
			return result
		}

		// Check if Flutter found the element
		select {
		case fr := <-flutterCh:
			d.inner.SetFindTimeout(d.findTimeoutMs)
			if fr == nil {
				// Flutter gave up (connection error, etc.) — continue inner-only
				searchCancel()
				// maestro-d: a step's own timeout replaces the 1s polls, so the inner
				// driver has searched for all of it.
				if own := ownTimeout(step); own > 0 && time.Since(started) >= own {
					return result
				}
				// Run inner driver with remaining time
				remaining := int(time.Until(deadline).Milliseconds())
				if remaining > 0 {
					d.inner.SetFindTimeout(remaining)
					result = d.inner.Execute(step)
					d.inner.SetFindTimeout(d.findTimeoutMs)
				}
				return result
			}
			// Flutter found it! Give inner driver one last chance (element might be painting)
			logger.Info("Flutter: found element (node #%d at %d,%d), giving inner driver last chance", fr.node.ID, fr.cx, fr.cy)
			searchCancel()
			d.inner.SetFindTimeout(innerGraceTimeout)
			result = d.inner.Execute(step)
			d.inner.SetFindTimeout(d.findTimeoutMs)
			if result.Success || errors.Is(result.Error, core.ErrPartlyTyped) {
				return result // typing the text again would type the start twice
			}
			// Inner truly can't see it → use Flutter coordinates
			return d.executeFlutterResult(step, fr)
		default:
			// Flutter still searching, continue loop
		}
	}

	// Inner driver exhausted timeout — wait for Flutter's final answer
	searchCancel()
	fr := <-flutterCh
	d.inner.SetFindTimeout(d.findTimeoutMs)

	if fr != nil {
		logger.Info("Flutter: found element after inner timeout (node #%d at %d,%d)", fr.node.ID, fr.cx, fr.cy)
		return d.executeFlutterResult(step, fr)
	}

	// Both failed
	return result
}

// ownTimeout is the timeout that the step itself names, or 0.
func ownTimeout(step flow.Step) time.Duration {
	ms := 0
	switch s := step.(type) {
	case *flow.TapOnStep:
		ms = s.TimeoutMs
	case *flow.DoubleTapOnStep:
		ms = s.TimeoutMs
	case *flow.LongPressOnStep:
		ms = s.TimeoutMs
	case *flow.AssertVisibleStep:
		ms = s.TimeoutMs
	case *flow.InputTextStep:
		ms = s.TimeoutMs
	case *flow.CopyTextFromStep:
		ms = s.TimeoutMs
	}
	return time.Duration(ms) * time.Millisecond
}

// flutterPollInterval paces the Flutter search loop. Chosen to sit under the
// inner driver's 1s poll so Flutter still answers first when it can, while
// leaving the VM Service idle in between.
const flutterPollInterval = 300 * time.Millisecond

// flutterPollLoop continuously searches the Flutter VM Service trees until the
// element is found or ctx ends. A search in progress goes on until round ends.
// With once it gives up when the look-up finds no VM service.
// Runs in a goroutine — always writes exactly one result to ch before returning.
func (d *FlutterDriver) flutterPollLoop(ctx, round context.Context, sel *flow.Selector, once bool, ch chan<- *flutterSearchResult) {
	for {
		select {
		case <-ctx.Done():
			ch <- nil
			return
		default:
		}

		if fr := d.searchFlutterOnce(round, sel); fr != nil {
			ch <- fr
			return
		}
		if once && d.client == nil {
			ch <- nil
			return
		}

		// Pace the loop. It used to spin with no delay, so a search that ran to
		// timeout re-serialised the app's trees out of the VM Service as fast
		// as the connection allowed — for the whole find window, contending
		// with the app it was inspecting (#152). A tree that has not been
		// repainted cannot start matching, so polling faster than the app can
		// change buys nothing.
		select {
		case <-ctx.Done():
			ch <- nil
			return
		case <-time.After(flutterPollInterval):
		}
	}
}

// flutterSearchResult holds the element location found via Flutter VM Service.
type flutterSearchResult struct {
	node       *SemanticsNode
	bounds     core.Bounds
	cx, cy     int
	isSuffix   bool
	pixelRatio float64
}

// searchFlutterOnce does a single search attempt across semantics and widget trees.
func (d *FlutterDriver) searchFlutterOnce(ctx context.Context, sel *flow.Selector) *flutterSearchResult {
	// Semantics only to begin with. The widget dump is megabytes on a real app
	// — 2.9MB was reported — and it is consulted solely when the semantics
	// search finds nothing, so fetching it up front paid that cost on every
	// poll of every step, including the ones that matched immediately (#152).
	semanticsDump, _, err := d.getFlutterTrees(ctx, false)
	if err != nil {
		logger.Debug("Flutter fallback: failed to get trees: %v", err)
		return nil
	}

	root, pixelRatio, err := ParseSemanticsTree(semanticsDump)
	if err != nil {
		logger.Debug("Flutter fallback: failed to parse semantics tree: %v", err)
		return nil
	}

	// iOS WDA uses points (logical pixels), not physical pixels.
	// Flutter's Rect is already in logical pixels, so skip the pixelRatio scaling.
	if d.isIOS {
		pixelRatio = 1.0
	}

	// Step 1: Search semantics tree directly
	nodes := searchSemanticsTree(root, sel)
	isSuffix := false

	// Step 2: If not found, try widget tree cross-reference. Fetched here, not
	// above, so a search the semantics tree can answer never pays for it.
	if len(nodes) == 0 {
		_, widgetDump, werr := d.getFlutterTrees(ctx, true)
		if werr != nil || widgetDump == "" {
			return nil
		}
		logger.Debug("Flutter fallback: searching widget tree (%d bytes)", len(widgetDump))
		var match *WidgetTreeMatch
		if sel.Text != "" {
			match = SearchWidgetTreeForText(widgetDump, sel.Text)
		}
		if match == nil && sel.ID != "" {
			match = SearchWidgetTreeForID(widgetDump, sel.ID)
		}
		if match != nil {
			logger.Debug("Flutter fallback: widget tree match (type=%s, label=%q, nearbyText=%q, suffix=%v)",
				match.MatchType, match.LabelText, match.NearbyText, match.IsSuffix)
			isSuffix = match.IsSuffix
			nodes = match.CrossReferenceWithSemantics(root)
		}
	}

	if len(nodes) == 0 {
		logger.Debug("Flutter fallback: no matching node (text=%q, id=%q)", sel.Text, sel.ID)
		return nil
	}

	node := nodes[0]
	bounds := node.Rect.ToBounds(pixelRatio)
	cx, cy := bounds.Center()

	return &flutterSearchResult{
		node:       node,
		bounds:     bounds,
		cx:         cx,
		cy:         cy,
		isSuffix:   isSuffix,
		pixelRatio: pixelRatio,
	}
}

// getFlutterTrees fetches the semantics tree (and optionally widget tree).
// If the client is broken, attempts reconnection once. ctx ends the wait for
// the look-up or an answer; both the look-up and the connection stay.
func (d *FlutterDriver) getFlutterTrees(ctx context.Context, needWidgetTree bool) (semanticsDump, widgetDump string, err error) {
	if err := d.connect(ctx); err != nil {
		return "", "", err
	}

	semanticsDump, err = d.client.GetSemanticsTree(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return "", "", err
		}
		// Connection might be broken — try reconnecting once
		logger.Debug("Flutter fallback: semantics tree error, reconnecting: %v", err)
		d.closeClient()
		if reconnErr := d.connect(ctx); reconnErr != nil {
			return "", "", fmt.Errorf("connection lost: %w (reconnecting: %w)", err, reconnErr)
		}
		semanticsDump, err = d.client.GetSemanticsTree(ctx)
		if err != nil {
			return "", "", err
		}
	}

	if needWidgetTree {
		widgetDump, _ = d.client.GetWidgetTree(ctx) // best-effort
	}

	return semanticsDump, widgetDump, nil
}

// executeFlutterResult takes a Flutter search result and executes the action.
func (d *FlutterDriver) executeFlutterResult(step flow.Step, fr *flutterSearchResult) *core.CommandResult {
	cx, cy := fr.cx, fr.cy

	// Viewport check: Flutter's widget/semantics trees include lazy ListView
	// items that are laid out in the cache-extent buffer (just past the
	// visible viewport). Their reported coordinates may still fall within
	// the device screen bounds, but a tap there lands on the system nav bar
	// or on a different widget that is actually painted at that position.
	// Reject when the tap point is in the system-bar safe area or fully
	// outside the screen, with a clear error so the user knows to scroll.
	if !fr.isSuffix && shouldRejectAsOffscreen(d.inner.GetPlatformInfo(), cx, cy) {
		sel := extractSelector(step)
		describe := ""
		if sel != nil {
			describe = sel.Describe()
		}
		info := d.inner.GetPlatformInfo()
		sw, sh := 0, 0
		if info != nil {
			sw, sh = info.ScreenWidth, info.ScreenHeight
		}
		logger.Info("Flutter fallback: rejecting offscreen tap (node #%d at %d,%d on %dx%d screen)", fr.node.ID, cx, cy, sw, sh)
		return core.ErrorResult(
			fmt.Errorf("element %s located by Flutter VM service at (%d,%d) but that's outside the visible viewport of the %dx%d screen — element is likely in a lazy ListView cache buffer; use scrollUntilVisible to bring it into view first", describe, cx, cy, sw, sh),
			"",
		)
	}

	if fr.isSuffix {
		rightEdge := int(fr.node.Rect.Right * fr.pixelRatio)
		cx = rightEdge - int(12*fr.pixelRatio)

		// Pre-focus: tap center of the TextField so the suffix becomes tappable
		switch step.(type) {
		case *flow.TapOnStep, *flow.DoubleTapOnStep, *flow.LongPressOnStep:
			centerX, centerY := fr.bounds.Center()
			focusTap := &flow.TapOnPointStep{X: centerX, Y: centerY}
			focusTap.StepType = flow.StepTapOnPoint
			d.inner.Execute(focusTap)
			time.Sleep(500 * time.Millisecond)
		}

		logger.Info("Flutter fallback: suffix icon — targeting right edge (node #%d at %d,%d)", fr.node.ID, cx, cy)
	} else {
		logger.Info("Flutter fallback: executing at coordinates (node #%d at %d,%d)", fr.node.ID, cx, cy)
	}

	return d.executeWithCoordinates(step, fr.node, cx, cy, fr.bounds)
}

// shouldRejectAsOffscreen decides whether a Flutter-located tap point is
// likely outside the visible viewport (system-bar safe-area buffer, or fully
// off the screen). Permissive when screen size is unknown.
//
// Safe-area heuristic: top 3% (status bar / notch) and bottom 5% (nav bar /
// gesture area). Tappable content rarely lands here; when it does, the
// inner driver usually sees it directly without needing Flutter fallback.
func shouldRejectAsOffscreen(info *core.PlatformInfo, cx, cy int) bool {
	if info == nil || info.ScreenWidth <= 0 || info.ScreenHeight <= 0 {
		return false
	}
	if cx < 0 || cx >= info.ScreenWidth || cy < 0 || cy >= info.ScreenHeight {
		return true
	}
	topInset := info.ScreenHeight * 3 / 100
	bottomInset := info.ScreenHeight - info.ScreenHeight*5/100
	return cy < topInset || cy > bottomInset
}

// searchSemanticsTree searches the parsed semantics tree for matching nodes.
func searchSemanticsTree(root *SemanticsNode, sel *flow.Selector) []*SemanticsNode {
	var nodes []*SemanticsNode
	if sel.ID != "" {
		nodes = FindByIdentifier(root, sel.ID)
		if len(nodes) == 0 {
			nodes = FindByLabel(root, sel.ID)
		}
	}
	if len(nodes) == 0 && sel.Text != "" {
		nodes = FindByIdentifier(root, sel.Text)
		if len(nodes) == 0 {
			nodes = FindByLabel(root, sel.Text)
		}
		if len(nodes) == 0 {
			nodes = FindByHint(root, sel.Text)
		}
	}
	return nodes
}

// executeWithCoordinates dispatches the step using the element's coordinates.
func (d *FlutterDriver) executeWithCoordinates(step flow.Step, node *SemanticsNode, cx, cy int, bounds core.Bounds) *core.CommandResult {
	elemInfo := &core.ElementInfo{
		Text:   node.Label,
		Bounds: bounds,
		ID:     node.Identifier,
	}

	switch s := step.(type) {
	case *flow.TapOnStep:
		tapStep := &flow.TapOnPointStep{
			X:         cx,
			Y:         cy,
			LongPress: s.LongPress,
			Repeat:    s.Repeat,
		}
		tapStep.StepType = flow.StepTapOnPoint
		return d.inner.Execute(tapStep)

	case *flow.DoubleTapOnStep:
		tapStep := &flow.TapOnPointStep{
			X:      cx,
			Y:      cy,
			Repeat: 2,
		}
		tapStep.StepType = flow.StepTapOnPoint
		return d.inner.Execute(tapStep)

	case *flow.LongPressOnStep:
		tapStep := &flow.TapOnPointStep{
			X:         cx,
			Y:         cy,
			LongPress: true,
		}
		tapStep.StepType = flow.StepTapOnPoint
		return d.inner.Execute(tapStep)

	case *flow.AssertVisibleStep:
		return core.SuccessResult(
			fmt.Sprintf("Element found via Flutter VM service (node #%d)", node.ID),
			elemInfo,
		)

	case *flow.InputTextStep, *flow.CopyTextFromStep:
		tapStep := &flow.TapOnPointStep{X: cx, Y: cy}
		tapStep.StepType = flow.StepTapOnPoint
		tapResult := d.inner.Execute(tapStep)
		if !tapResult.Success {
			return tapResult
		}
		return d.inner.Execute(step)
	}

	// Unreachable: isElementFindingStep filters the same types handled above.
	return core.ErrorResult(fmt.Errorf("unsupported step type for Flutter fallback: %T", step), "")
}

// Close ends the look-up in progress and the VM Service connection, and
// returns when nothing of them is left.
func (d *FlutterDriver) Close() {
	d.endConnection()
}

// isElementFindingStep returns true for step types that involve finding an element.
func isElementFindingStep(step flow.Step) bool {
	switch step.(type) {
	case *flow.TapOnStep, *flow.DoubleTapOnStep, *flow.LongPressOnStep,
		*flow.AssertVisibleStep, *flow.InputTextStep, *flow.CopyTextFromStep:
		return true
	}
	return false
}

// isElementNotFoundError checks if a command result indicates an element-not-found error.
// A text that is partly typed never is one, whatever its driver's error says:
// its element was found, and running the step again would type the start twice.
func isElementNotFoundError(result *core.CommandResult) bool {
	if result.Error == nil && result.Message == "" {
		return false
	}
	if errors.Is(result.Error, core.ErrPartlyTyped) {
		return false
	}

	check := func(s string) bool {
		s = strings.ToLower(s)
		return strings.Contains(s, "not found") ||
			strings.Contains(s, "not visible") ||
			strings.Contains(s, "no such element") ||
			strings.Contains(s, "could not be located")
	}

	if result.Error != nil && check(result.Error.Error()) {
		return true
	}
	return result.Message != "" && check(result.Message)
}

// extractSelector gets the selector from element-finding steps.
func extractSelector(step flow.Step) *flow.Selector {
	switch s := step.(type) {
	case *flow.TapOnStep:
		return &s.Selector
	case *flow.DoubleTapOnStep:
		return &s.Selector
	case *flow.LongPressOnStep:
		return &s.Selector
	case *flow.AssertVisibleStep:
		return &s.Selector
	case *flow.InputTextStep:
		return &s.Selector
	case *flow.CopyTextFromStep:
		return &s.Selector
	}
	return nil
}

// --- Pass-through methods ---

func (d *FlutterDriver) Screenshot() ([]byte, error)         { return d.inner.Screenshot() }
func (d *FlutterDriver) Hierarchy() ([]byte, error)          { return d.inner.Hierarchy() }
func (d *FlutterDriver) GetState() *core.StateSnapshot       { return d.inner.GetState() }
func (d *FlutterDriver) GetPlatformInfo() *core.PlatformInfo { return d.inner.GetPlatformInfo() }
func (d *FlutterDriver) SetFindTimeout(ms int) {
	d.findTimeoutMs = ms
	d.inner.SetFindTimeout(ms)
}
func (d *FlutterDriver) SetWaitForIdleTimeout(ms int) error {
	return d.inner.SetWaitForIdleTimeout(ms)
}
func (d *FlutterDriver) SetContext(ctx context.Context) {
	d.ctx = ctx
	d.inner.SetContext(ctx)
}

func (d *FlutterDriver) parentContext() context.Context {
	if d.ctx != nil {
		return d.ctx
	}
	return context.Background()
}

// --- Optional interface forwarding ---

func (d *FlutterDriver) CDPState() *core.CDPInfo {
	if p, ok := d.inner.(core.CDPStateProvider); ok {
		return p.CDPState()
	}
	return nil
}

func (d *FlutterDriver) ForceStop(appID string) error {
	if m, ok := d.inner.(core.AppLifecycleManager); ok {
		return m.ForceStop(appID)
	}
	return fmt.Errorf("inner driver does not support ForceStop")
}

func (d *FlutterDriver) ClearAppData(appID string) error {
	if m, ok := d.inner.(core.AppLifecycleManager); ok {
		return m.ClearAppData(appID)
	}
	return fmt.Errorf("inner driver does not support ClearAppData")
}

func (d *FlutterDriver) DetectWebView() (*core.WebViewInfo, error) {
	if w, ok := d.inner.(core.WebViewDetector); ok {
		return w.DetectWebView()
	}
	return nil, fmt.Errorf("inner driver does not support DetectWebView")
}

// Inner returns the underlying driver for optional interface access.
func (d *FlutterDriver) Inner() core.Driver { return d.inner }

// LocateElement passes through to the wrapped driver, so a real element lookup
// is not hidden by the wrapper. When the wrapped driver has no lookup, or its
// lookup finds nothing with a size, the wrapper's own visibility check answers,
// with the Flutter VM-service fallback assertVisible gets, and its result
// carries the bounds.
func (d *FlutterDriver) LocateElement(sel flow.Selector) (*core.ElementInfo, error) {
	if locator, ok := d.inner.(core.ElementLocator); ok {
		element, err := locator.LocateElement(sel)
		if err == nil && element != nil && element.Bounds.Width > 0 && element.Bounds.Height > 0 {
			return element, nil
		}
	}
	found := d.Execute(&flow.AssertVisibleStep{
		BaseStep: flow.BaseStep{StepType: flow.StepAssertVisible},
		Selector: sel,
	})
	if !found.Success {
		return nil, fmt.Errorf("%s", found.Message)
	}
	return found.Element, nil
}

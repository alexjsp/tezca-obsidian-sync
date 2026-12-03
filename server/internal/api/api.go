// Package api implements the HTTP API and setup pages (docs/protocol.md, "HTTP API").
package api

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	qrcode "github.com/skip2/go-qrcode"

	"tezca/server/internal/blobs"
	"tezca/server/internal/sigs"
	"tezca/server/internal/store"
	"tezca/server/internal/ws"
)

const (
	MaxPairing     = 64 << 10
	MaxBody        = 256 << 10 // JSON request bodies; blob bodies have their own limit
	BlobOverhead   = 40        // nonce(24) + Poly1305 tag(16)
	DefaultMaxBlob = 100 << 20
	DefaultGuestMB = 1024 // TEZCA_GUEST_QUOTA_MB
	MaxSkew        = 300  // seconds
	// DefaultBodyTimeout bounds reading a JSON request body; DefaultBlobIdleTimeout bounds each
	// wait for more of a blob upload's body (an upload may take as long as it keeps moving).
	DefaultBodyTimeout     = 30 * time.Second
	DefaultBlobIdleTimeout = 60 * time.Second
	PairingTTL             = 15 * time.Minute
	DefaultInvite          = 7 * 24 * time.Hour
	MaxInvite              = 30 * 24 * time.Hour
	MinInvite              = time.Minute
	ProtocolVersion        = ws.ProtocolVersion
	// DefaultPluginRepo is the GitHub repo people add in BRAT to install the plugin.
	DefaultPluginRepo = "alexjsp/tezca-obsidian-sync"
)

// Config configures the API.
type Config struct {
	Store     *store.Store
	Hub       http.Handler // serves /ws
	ServerID  string
	PublicURL string // optional; otherwise derived from X-Forwarded-Proto / Host
	Name      string
	// PluginRepo is the plugin's GitHub "owner/repo", which the setup pages tell people to add in
	// BRAT (TEZCA_PLUGIN_REPO; default DefaultPluginRepo).
	PluginRepo string
	Logger     *slog.Logger
	Now        func() time.Time

	Blobs        blobs.BlobStore // blob bytes; blob routes are disabled if nil
	MaxBlobBytes int64           // max plaintext blob size (default DefaultMaxBlob)
	// GuestQuotaBytes caps what each guest stores: the blobs they upload plus the updates and
	// snapshots they author (store.UserBytes; 0 = unlimited).
	GuestQuotaBytes int64

	Notify Notifier // live sessions (the ws Hub); optional

	BodyTimeout     time.Duration // default DefaultBodyTimeout
	BlobIdleTimeout time.Duration // default DefaultBlobIdleTimeout

	// ClientIP returns a request's client address, for per-address limits (default: the TCP peer).
	ClientIP func(*http.Request) string
	// FailBurst failed attempts at a claim code, invite token or pairing id are allowed per client
	// address, then one more per FailEvery (defaults DefaultFailBurst, DefaultFailEvery).
	FailBurst int
	FailEvery time.Duration
	// ReplayCap bounds the signatures remembered for replay protection (default
	// DefaultReplayCap). While it's full, state-changing signed requests get 503.
	ReplayCap int
}

// Notifier reaches live WebSocket sessions after a membership or key change.
type Notifier interface {
	// SpaceChanged pushes SpaceChanged{space} to every session of each listed user.
	SpaceChanged(space string, signPks [][]byte)
	// EvictMember ends signPk's live subscriptions to space's feed and docs.
	EvictMember(space string, signPk []byte)
	// DisconnectUser closes every live session of signPk.
	DisconnectUser(signPk []byte)
}

// API is the HTTP handler.
type API struct {
	cfg    Config
	log    *slog.Logger
	mux    *http.ServeMux
	replay *replayCache
	fails  *failLimiter
}

// New returns the HTTP handler.
func New(cfg Config) *API {
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.MaxBlobBytes <= 0 {
		cfg.MaxBlobBytes = DefaultMaxBlob
	}
	if cfg.BodyTimeout <= 0 {
		cfg.BodyTimeout = DefaultBodyTimeout
	}
	if cfg.BlobIdleTimeout <= 0 {
		cfg.BlobIdleTimeout = DefaultBlobIdleTimeout
	}
	if cfg.ClientIP == nil {
		cfg.ClientIP = remoteIP
	}
	if cfg.FailBurst <= 0 {
		cfg.FailBurst = DefaultFailBurst
	}
	if cfg.FailEvery <= 0 {
		cfg.FailEvery = DefaultFailEvery
	}
	cfg.PublicURL = strings.TrimRight(cfg.PublicURL, "/")
	if !ValidPluginRepo(cfg.PluginRepo) {
		cfg.PluginRepo = DefaultPluginRepo
	}
	a := &API{cfg: cfg, log: cfg.Logger, mux: http.NewServeMux(), replay: newReplayCache(cfg.ReplayCap),
		fails: newFailLimiter(cfg.FailBurst, cfg.FailEvery)}
	m := a.mux
	m.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "ok") })
	m.HandleFunc("GET /api/info", a.info)
	m.HandleFunc("GET /icon.svg", serveIcon)
	m.HandleFunc("GET /favicon.ico", serveIcon)
	m.HandleFunc("GET /apple-touch-icon.png", serveTouchIcon)
	m.HandleFunc("GET /{$}", a.landing)
	m.HandleFunc("GET /claim", a.limited(a.claimPage))
	m.HandleFunc("GET /claim/qr.png", a.limited(a.claimQR))
	m.HandleFunc("GET /invite", a.invitePage)
	m.HandleFunc("GET /invite.js", serveInviteJS)
	m.HandleFunc("GET /qrcode.js", serveQRCodeJS)
	m.HandleFunc("POST /api/claim", a.limited(a.claim))
	m.HandleFunc("POST /api/invites", a.createInvite)
	m.HandleFunc("GET /api/invites", a.listInvites)
	m.HandleFunc("POST /api/redeem", a.limited(a.redeem))
	m.HandleFunc("GET /api/users", a.listUsers)
	m.HandleFunc("DELETE /api/users/{sign_pk}", a.removeUser)
	m.HandleFunc("PUT /api/users/{sign_pk}/role", a.setUserRole)
	m.HandleFunc("POST /api/pairings", a.createPairing)
	m.HandleFunc("GET /api/pairings/{id}", a.limited(a.takePairing))
	if cfg.Blobs != nil {
		m.HandleFunc("PUT /api/spaces/{space_id}/blobs/{blob_id}", a.putBlob)
		m.HandleFunc("GET /api/spaces/{space_id}/blobs/{blob_id}", a.getBlob) // GET patterns also match HEAD
	}
	m.HandleFunc("POST /api/spaces/{space_id}/invites", a.createShareInvite)
	m.HandleFunc("GET /api/spaces/{space_id}/invites", a.listShareInvites)
	m.HandleFunc("DELETE /api/spaces/{space_id}/invites/{token}", a.revokeShareInvite)
	m.HandleFunc("POST /api/share-invites/redeem", a.limited(a.redeemShareInvite))
	m.HandleFunc("PUT /api/spaces/{space_id}/keys", a.putKeys)
	m.HandleFunc("PUT /api/spaces/{space_id}/members/{sign_pk}", a.setMemberRole)
	m.HandleFunc("DELETE /api/spaces/{space_id}/members/{sign_pk}", a.removeMember)
	m.HandleFunc("POST /api/spaces/{space_id}/rotate", a.rotate)
	if cfg.Hub != nil {
		m.Handle("GET /ws", cfg.Hub)
	}
	return a
}

// ServeHTTP adds permissive CORS to /api/* (auth is by signature, never cookies) and answers
// preflight requests, bounds how long reading a request body may take, then dispatches.
func (a *API) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	a.limitBodyRead(w, r)
	if strings.HasPrefix(r.URL.Path, "/api/") {
		h := w.Header()
		h.Set("Access-Control-Allow-Origin", "*")
		h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
		h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, HEAD, OPTIONS")
		h.Set("Access-Control-Max-Age", "86400")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
	}
	a.mux.ServeHTTP(w, r)
}

// limitBodyRead sets a read deadline for requests with a body, so a client can't hold a
// connection open by sending its body slowly. The server has no global ReadTimeout because that
// would also cut off large blob uploads; instead a blob PUT gets an idle deadline that moves
// forward whenever more of the body arrives, and every other body must arrive within
// BodyTimeout. The deadline is cleared once the body has been read: left in place it would
// cancel the request's context while a long response (a blob download) is still being written.
func (a *API) limitBodyRead(w http.ResponseWriter, r *http.Request) {
	if r.Body == nil || r.Body == http.NoBody || r.Method == http.MethodGet || r.Method == http.MethodHead {
		return
	}
	rc := http.NewResponseController(w)
	b := &deadlineBody{ReadCloser: r.Body, rc: rc}
	d := a.cfg.BodyTimeout
	if r.Method == http.MethodPut && strings.Contains(r.URL.Path, "/blobs/") {
		b.idle = a.cfg.BlobIdleTimeout
		d = b.idle
	}
	// Set up front too: a handler that fails before reading leaves the server to drain the body.
	if rc.SetReadDeadline(time.Now().Add(d)) != nil {
		return // not supported by this ResponseWriter
	}
	r.Body = b
}

// deadlineBody clears the connection's read deadline when the body has been read to the end.
// With idle > 0 it also pushes the deadline idle into the future before every read.
type deadlineBody struct {
	io.ReadCloser
	rc   *http.ResponseController
	idle time.Duration
	done bool
}

func (b *deadlineBody) Read(p []byte) (int, error) {
	if b.done {
		return b.ReadCloser.Read(p)
	}
	if b.idle > 0 {
		b.rc.SetReadDeadline(time.Now().Add(b.idle))
	}
	n, err := b.ReadCloser.Read(p)
	if err == io.EOF {
		b.done = true
		b.rc.SetReadDeadline(time.Time{})
	}
	// On any other error (a timeout, a too-large body) the deadline stays, so the server's own
	// attempt to drain the rest of the body after the handler can't block either.
	return n, err
}

// PublicURL returns the configured public URL or one derived from the request.
func (a *API) PublicURL(r *http.Request) string {
	if a.cfg.PublicURL != "" {
		return a.cfg.PublicURL
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if p := r.Header.Get("X-Forwarded-Proto"); p != "" {
		scheme = strings.ToLower(strings.TrimSpace(strings.Split(p, ",")[0]))
	}
	host := r.Host
	if h := r.Header.Get("X-Forwarded-Host"); h != "" {
		host = strings.TrimSpace(strings.Split(h, ",")[0])
	}
	return scheme + "://" + host
}

// ClaimLink is the obsidian:// deep link that claims the server.
func ClaimLink(publicURL, code string) string {
	return "obsidian://tezca?do=claim&host=" + url.QueryEscape(publicURL) + "&code=" + url.QueryEscape(code)
}

// JoinLink is the link for a host invite: this host's /invite page with the deep link's
// parameters in the fragment, which browsers never send to the server (protocol.md "Invite
// links"). The page's "Open in Obsidian" button is obsidian://tezca?<fragment>.
func JoinLink(publicURL, token string) string {
	return publicURL + "/invite#do=join&host=" + url.QueryEscape(publicURL) + "&token=" + url.QueryEscape(token)
}

// ───────────── helpers ─────────────

// B64 is a []byte that (un)marshals as unpadded base64url.
type B64 []byte

func (b B64) MarshalJSON() ([]byte, error) {
	return json.Marshal(base64.RawURLEncoding.EncodeToString(b))
}

func (b *B64) UnmarshalJSON(d []byte) error {
	var s string
	if err := json.Unmarshal(d, &s); err != nil {
		return err
	}
	v, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(s, "="))
	if err != nil {
		return fmt.Errorf("invalid base64url: %w", err)
	}
	*b = v
	return nil
}

type httpError struct {
	status int
	msg    string
}

func (e *httpError) Error() string { return e.msg }

func herr(status int, msg string) error { return &httpError{status, msg} }

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func (a *API) fail(w http.ResponseWriter, err error) {
	var he *httpError
	if errors.As(err, &he) {
		writeJSON(w, he.status, map[string]string{"error": he.msg})
		return
	}
	a.log.Error("http request failed", "err", err)
	writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
}

func readBody(r *http.Request) ([]byte, error) {
	b, err := io.ReadAll(http.MaxBytesReader(nil, r.Body, MaxBody))
	if err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			return nil, herr(http.StatusRequestEntityTooLarge, "body too large")
		}
		return nil, herr(http.StatusBadRequest, "cannot read body")
	}
	return b, nil
}

func decode(body []byte, v any) error {
	if err := json.Unmarshal(body, v); err != nil {
		return herr(http.StatusBadRequest, "invalid JSON: "+err.Error())
	}
	return nil
}

// authHeader is a parsed `Authorization: Tezca pk=…, ts=…, sig=…` header.
type authHeader struct {
	pk, sig []byte
	ts      int64
}

// parseAuth parses the Authorization header and checks the timestamp skew. It doesn't verify
// the signature.
func (a *API) parseAuth(r *http.Request) (authHeader, error) {
	h := r.Header.Get("Authorization")
	scheme, params, ok := strings.Cut(h, " ")
	if !ok || !strings.EqualFold(scheme, "Tezca") {
		return authHeader{}, herr(http.StatusUnauthorized, "missing Tezca authorization")
	}
	var ah authHeader
	var haveTS bool
	for _, p := range strings.Split(params, ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(p), "=")
		if !ok {
			continue
		}
		switch k {
		case "pk":
			ah.pk, _ = base64.RawURLEncoding.DecodeString(v)
		case "sig":
			ah.sig, _ = base64.RawURLEncoding.DecodeString(v)
		case "ts":
			var err error
			ah.ts, err = strconv.ParseInt(v, 10, 64)
			haveTS = err == nil
		}
	}
	if len(ah.pk) != 32 || len(ah.sig) != 64 || !haveTS || ah.ts < 0 {
		return authHeader{}, herr(http.StatusUnauthorized, "malformed authorization")
	}
	now := a.cfg.Now().Unix()
	if ah.ts < now-MaxSkew || ah.ts > now+MaxSkew {
		return authHeader{}, herr(http.StatusUnauthorized, "timestamp outside allowed skew")
	}
	return ah, nil
}

// verify checks the header's signature over the request and the body's SHA-256.
func (ah authHeader) verify(r *http.Request, bodySHA256 []byte) bool {
	return sigs.Verify(ah.pk, sigs.HTTPDigest(r.Method, r.RequestURI, uint64(ah.ts), bodySHA256), ah.sig)
}

// checkReplay refuses (409) a state-changing request whose signature was already used. Since
// the signature covers method, URI, ts and body, a client that sends the same request twice
// within one second must re-sign the second with a later ts. GET and HEAD are exempt: they change nothing, and identical reads in the same second legitimately carry
// identical signatures (Ed25519 is deterministic). So are blob PUTs, which are idempotent.
func (a *API) checkReplay(r *http.Request, ah authHeader) error {
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		return nil
	}
	fresh, full := a.replay.firstUse(ah.pk, ah.sig, ah.ts, a.cfg.Now().Unix())
	if full {
		a.log.Warn("replay cache full: refusing signed request")
		return herr(http.StatusServiceUnavailable, "server busy: try again shortly")
	}
	if !fresh {
		return herr(http.StatusConflict, "duplicate request: sign it again with a new timestamp")
	}
	return nil
}

// user returns the registered user for the header's key.
func (a *API) user(r *http.Request, ah authHeader) (store.User, error) {
	u, err := a.cfg.Store.GetUser(r.Context(), ah.pk)
	if errors.Is(err, store.ErrNotFound) {
		return store.User{}, herr(http.StatusUnauthorized, "unknown user")
	}
	return u, err
}

// authenticate verifies the `Authorization: Tezca pk=…, ts=…, sig=…` header against the
// request and returns the registered user and the (size-limited) request body.
func (a *API) authenticate(r *http.Request) (store.User, []byte, error) {
	body, err := readBody(r)
	if err != nil {
		return store.User{}, nil, err
	}
	ah, err := a.parseAuth(r)
	if err != nil {
		return store.User{}, nil, err
	}
	sum := sha256.Sum256(body)
	if !ah.verify(r, sum[:]) {
		return store.User{}, nil, herr(http.StatusUnauthorized, "bad signature")
	}
	// Only a registered user's signature is remembered, so unknown keys can't grow the cache.
	u, err := a.user(r, ah)
	if err != nil {
		return store.User{}, nil, err
	}
	if err := a.checkReplay(r, ah); err != nil {
		return store.User{}, nil, err
	}
	return u, body, nil
}

func roleName(r int) string {
	switch r {
	case store.HostAdmin:
		return "admin"
	case store.HostMember:
		return "member"
	case store.HostGuest:
		return "guest"
	}
	return "unknown"
}

// ───────────── handlers ─────────────

func (a *API) info(w http.ResponseWriter, r *http.Request) {
	claimed, err := a.cfg.Store.Claimed(r.Context())
	if err != nil {
		a.fail(w, err)
		return
	}
	out := map[string]any{
		"server_id":        a.cfg.ServerID,
		"protocol_version": ProtocolVersion,
		"claimed":          claimed,
		"name":             a.cfg.Name,
		"max_blob_bytes":   a.cfg.MaxBlobBytes,
		// update-log: the update log is kept for the history window and GetUpdates is served.
		"features": []string{"update-log"},
	}
	// A valid signature of a host user adds their role (M4). A missing or failing signature is
	// not an error here: the request is answered as if unsigned.
	if r.Header.Get("Authorization") != "" {
		if u, _, err := a.authenticate(r); err == nil {
			out["role"] = roleName(u.Role)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

type redeemReq struct {
	Code   string `json:"code"`
	Token  string `json:"token"`
	SignPk B64    `json:"sign_pk"`
	BoxPk  B64    `json:"box_pk"`
	Sig    B64    `json:"sig"`
}

func (q *redeemReq) check(token string) error {
	if token == "" || len(q.SignPk) != 32 || len(q.BoxPk) != 32 || len(q.Sig) != 64 {
		return herr(http.StatusBadRequest, "missing or malformed fields")
	}
	return nil
}

func (a *API) claim(w http.ResponseWriter, r *http.Request) {
	err := func() error {
		body, err := readBody(r)
		if err != nil {
			return err
		}
		var q redeemReq
		if err := decode(body, &q); err != nil {
			return err
		}
		if err := q.check(q.Code); err != nil {
			return err
		}
		if !sigs.Verify(q.SignPk, sigs.Redeem(a.cfg.ServerID, q.Code, q.SignPk, q.BoxPk), q.Sig) {
			return herr(http.StatusUnauthorized, "bad signature")
		}
		switch err := a.cfg.Store.Claim(r.Context(), q.Code, q.SignPk, q.BoxPk, a.cfg.Now().UnixMilli()); {
		case errors.Is(err, store.ErrClaimed):
			return herr(http.StatusConflict, "server already claimed")
		case errors.Is(err, store.ErrBadCode):
			return herr(http.StatusForbidden, "invalid claim code")
		case err != nil:
			return err
		}
		a.log.Info("server claimed", "admin", base64.RawURLEncoding.EncodeToString(q.SignPk))
		writeJSON(w, http.StatusOK, map[string]any{"server_id": a.cfg.ServerID, "role": "admin"})
		return nil
	}()
	if err != nil {
		a.fail(w, err)
	}
}

func (a *API) redeem(w http.ResponseWriter, r *http.Request) {
	err := func() error {
		body, err := readBody(r)
		if err != nil {
			return err
		}
		var q redeemReq
		if err := decode(body, &q); err != nil {
			return err
		}
		if err := q.check(q.Token); err != nil {
			return err
		}
		if !sigs.Verify(q.SignPk, sigs.Redeem(a.cfg.ServerID, q.Token, q.SignPk, q.BoxPk), q.Sig) {
			return herr(http.StatusUnauthorized, "bad signature")
		}
		role, err := a.cfg.Store.Redeem(r.Context(), q.Token, q.SignPk, q.BoxPk, a.cfg.Now().Unix())
		switch {
		case errors.Is(err, store.ErrNotFound):
			return herr(http.StatusNotFound, "invite not found")
		case errors.Is(err, store.ErrExpired):
			return herr(http.StatusGone, "invite expired")
		case errors.Is(err, store.ErrRedeemed):
			return herr(http.StatusConflict, "invite already redeemed")
		case err != nil:
			return err
		}
		writeJSON(w, http.StatusOK, map[string]any{"server_id": a.cfg.ServerID, "role": roleName(role)})
		return nil
	}()
	if err != nil {
		a.fail(w, err)
	}
}

func (a *API) createInvite(w http.ResponseWriter, r *http.Request) {
	err := func() error {
		u, body, err := a.authenticate(r)
		if err != nil {
			return err
		}
		if u.Role != store.HostAdmin {
			return herr(http.StatusForbidden, "admin only")
		}
		var q struct {
			Role       string `json:"role"`
			TTLSeconds int64  `json:"ttl_seconds"`
		}
		if len(body) > 0 {
			if err := decode(body, &q); err != nil {
				return err
			}
		}
		role := store.HostMember
		switch q.Role {
		case "", "member":
		case "guest":
			role = store.HostGuest
		default:
			return herr(http.StatusBadRequest, "role must be \"member\" or \"guest\"")
		}
		ttl := DefaultInvite
		if q.TTLSeconds > 0 {
			ttl = min(max(time.Duration(q.TTLSeconds)*time.Second, MinInvite), MaxInvite)
		}
		now := a.cfg.Now()
		exp := now.Add(ttl).Unix()
		tok, err := a.cfg.Store.CreateInvite(r.Context(), role, u.SignPk, now.Unix(), exp)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, map[string]any{"token": tok, "expires_at": exp, "link": JoinLink(a.PublicURL(r), tok)})
		return nil
	}()
	if err != nil {
		a.fail(w, err)
	}
}

func (a *API) listInvites(w http.ResponseWriter, r *http.Request) {
	err := func() error {
		u, _, err := a.authenticate(r)
		if err != nil {
			return err
		}
		if u.Role != store.HostAdmin {
			return herr(http.StatusForbidden, "admin only")
		}
		invs, err := a.cfg.Store.ListInvites(r.Context())
		if err != nil {
			return err
		}
		type item struct {
			TokenHint  string `json:"token_hint"`
			Role       string `json:"role"`
			ExpiresAt  int64  `json:"expires_at"`
			RedeemedBy *B64   `json:"redeemed_by"`
		}
		out := make([]item, 0, len(invs))
		for _, i := range invs {
			it := item{TokenHint: i.Token[:min(6, len(i.Token))] + "…", Role: roleName(i.Role), ExpiresAt: i.ExpiresAt}
			if i.RedeemedBy != nil {
				b := B64(i.RedeemedBy)
				it.RedeemedBy = &b
			}
			out = append(out, it)
		}
		writeJSON(w, http.StatusOK, map[string]any{"invites": out})
		return nil
	}()
	if err != nil {
		a.fail(w, err)
	}
}

// unixSeconds normalizes a stored user created_at (unix ms for the claiming admin, unix seconds
// for everyone else) to seconds.
func unixSeconds(t int64) int64 {
	if t > 1e11 { // seconds that large are thousands of years away
		return t / 1000
	}
	return t
}

func (a *API) listUsers(w http.ResponseWriter, r *http.Request) {
	err := func() error {
		u, _, err := a.authenticate(r)
		if err != nil {
			return err
		}
		if u.Role != store.HostAdmin {
			return herr(http.StatusForbidden, "admin only")
		}
		users, err := a.cfg.Store.ListUsers(r.Context())
		if err != nil {
			return err
		}
		type item struct {
			SignPk    B64    `json:"sign_pk"`
			BoxPk     B64    `json:"box_pk"`
			Role      string `json:"role"`
			CreatedAt int64  `json:"created_at"`
		}
		out := make([]item, 0, len(users))
		for _, x := range users {
			out = append(out, item{SignPk: x.SignPk, BoxPk: x.BoxPk, Role: roleName(x.Role), CreatedAt: unixSeconds(x.CreatedAt)})
		}
		writeJSON(w, http.StatusOK, map[string]any{"users": out})
		return nil
	}()
	if err != nil {
		a.fail(w, err)
	}
}

// removeUser: DELETE /api/users/{sign_pk} (admin). Removes the user and their access, then ends
// their live sessions and tells the members of their spaces.
func (a *API) removeUser(w http.ResponseWriter, r *http.Request) {
	err := func() error {
		u, _, err := a.authenticate(r)
		if err != nil {
			return err
		}
		target, err := memberPath(r)
		if err != nil {
			return err
		}
		spaces, err := a.cfg.Store.RemoveUser(r.Context(), u.SignPk, target)
		switch {
		case errors.Is(err, store.ErrForbidden):
			return herr(http.StatusForbidden, "admin only")
		case errors.Is(err, store.ErrNotFound):
			return herr(http.StatusNotFound, "user not found")
		case errors.Is(err, store.ErrLastAdmin):
			return herr(http.StatusConflict, "the server must keep at least one admin")
		case err != nil:
			return err
		}
		a.log.Info("user removed", "user", base64.RawURLEncoding.EncodeToString(target), "by", base64.RawURLEncoding.EncodeToString(u.SignPk))
		if a.cfg.Notify != nil {
			a.cfg.Notify.DisconnectUser(target)
			for _, sp := range spaces {
				a.cfg.Notify.EvictMember(sp, target)
			}
		}
		for _, sp := range spaces {
			a.notifyMembers(r, sp)
		}
		writeJSON(w, http.StatusOK, map[string]any{})
		return nil
	}()
	if err != nil {
		a.fail(w, err)
	}
}

// setUserRole: PUT /api/users/{sign_pk}/role {"role": "admin"|"member"} (admin). Their live
// sessions are closed so they reconnect with the new role.
func (a *API) setUserRole(w http.ResponseWriter, r *http.Request) {
	err := func() error {
		u, body, err := a.authenticate(r)
		if err != nil {
			return err
		}
		target, err := memberPath(r)
		if err != nil {
			return err
		}
		var q struct {
			Role string `json:"role"`
		}
		if err := decode(body, &q); err != nil {
			return err
		}
		var role int
		switch q.Role {
		case "admin":
			role = store.HostAdmin
		case "member":
			role = store.HostMember
		default:
			return herr(http.StatusBadRequest, `role must be "admin" or "member"`)
		}
		err = a.cfg.Store.SetUserRole(r.Context(), u.SignPk, target, role)
		switch {
		case errors.Is(err, store.ErrForbidden):
			return herr(http.StatusForbidden, "admin only")
		case errors.Is(err, store.ErrNotFound):
			return herr(http.StatusNotFound, "user not found")
		case errors.Is(err, store.ErrGuest):
			return herr(http.StatusConflict, "guests can't be made admins or members")
		case errors.Is(err, store.ErrLastAdmin):
			return herr(http.StatusConflict, "the server must keep at least one admin")
		case err != nil:
			return err
		}
		a.log.Info("user role changed", "user", base64.RawURLEncoding.EncodeToString(target), "role", q.Role, "by", base64.RawURLEncoding.EncodeToString(u.SignPk))
		if a.cfg.Notify != nil {
			a.cfg.Notify.DisconnectUser(target)
		}
		writeJSON(w, http.StatusOK, map[string]any{"role": q.Role})
		return nil
	}()
	if err != nil {
		a.fail(w, err)
	}
}

func (a *API) createPairing(w http.ResponseWriter, r *http.Request) {
	err := func() error {
		u, body, err := a.authenticate(r)
		if err != nil {
			return err
		}
		var q struct {
			Ciphertext B64 `json:"ciphertext"`
		}
		if err := decode(body, &q); err != nil {
			return err
		}
		if len(q.Ciphertext) == 0 {
			return herr(http.StatusBadRequest, "ciphertext required")
		}
		if len(q.Ciphertext) > MaxPairing {
			return herr(http.StatusRequestEntityTooLarge, "ciphertext exceeds 64 KiB")
		}
		now := a.cfg.Now()
		exp := now.Add(PairingTTL).Unix()
		id, err := a.cfg.Store.CreatePairing(r.Context(), u.SignPk, q.Ciphertext, now.Unix(), exp)
		if errors.Is(err, store.ErrQuota) {
			return herr(http.StatusTooManyRequests, "too many open pairings; use or wait for one to expire")
		}
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, map[string]any{"id": id, "expires_at": exp})
		return nil
	}()
	if err != nil {
		a.fail(w, err)
	}
}

func (a *API) takePairing(w http.ResponseWriter, r *http.Request) {
	ct, err := a.cfg.Store.TakePairing(r.Context(), r.PathValue("id"), a.cfg.Now().Unix())
	if errors.Is(err, store.ErrNotFound) {
		a.fail(w, herr(http.StatusNotFound, "pairing not found"))
		return
	}
	if err != nil {
		a.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ciphertext": B64(ct)})
}

// ───────────── pages ─────────────

// validClaimCode returns the current claim code if code matches it and the server is unclaimed.
func (a *API) validClaimCode(r *http.Request) (string, bool) {
	code := r.URL.Query().Get("code")
	cur, err := a.cfg.Store.ClaimCode(r.Context())
	if err != nil || code == "" || len(code) != len(cur) {
		return "", false
	}
	var v byte
	for i := range code {
		v |= code[i] ^ cur[i]
	}
	return cur, v == 0
}

func (a *API) claimQR(w http.ResponseWriter, r *http.Request) {
	code, ok := a.validClaimCode(r)
	if !ok {
		http.NotFound(w, r)
		return
	}
	png, err := qrcode.Encode(ClaimLink(a.PublicURL(r), code), qrcode.Medium, 320)
	if err != nil {
		a.fail(w, err)
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-store")
	w.Write(png)
}

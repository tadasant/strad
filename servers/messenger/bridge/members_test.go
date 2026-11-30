// Copyright (C) 2026 Tadas Antanavicius
//
// This program is free software: you can redistribute it and/or modify it
// under the terms of the GNU Affero General Public License as published by the
// Free Software Foundation, either version 3 of the License, or (at your
// option) any later version. See LICENSE in this directory.

package main

// The member list, end to end: bridgev2's own room creation and participant
// sync (the code mautrix-meta's chat resyncs and add/remove-participant events
// go through) against the headless Matrix side, read back over the loopback
// API. A stub stands in for the network; the bridge, the portal logic and the
// SQLite file are real. Every name is synthetic.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"go.mau.fi/util/configupgrade"
	"go.mau.fi/util/dbutil"
	"go.mau.fi/util/ptr"
	"gopkg.in/yaml.v3"
	"maunium.net/go/mautrix/bridgev2"
	"maunium.net/go/mautrix/bridgev2/bridgeconfig"
	"maunium.net/go/mautrix/bridgev2/commands"
	"maunium.net/go/mautrix/bridgev2/database"
	"maunium.net/go/mautrix/bridgev2/networkid"
	"maunium.net/go/mautrix/event"
	"maunium.net/go/mautrix/id"
)

type stubNetwork struct{}

func (stubNetwork) Init(*bridgev2.Bridge)              {}
func (stubNetwork) Start(context.Context) error        { return nil }
func (stubNetwork) GetDBMetaTypes() database.MetaTypes { return database.MetaTypes{} }
func (stubNetwork) GetCapabilities() *bridgev2.NetworkGeneralCapabilities {
	return &bridgev2.NetworkGeneralCapabilities{}
}
func (stubNetwork) GetName() bridgev2.BridgeName {
	return bridgev2.BridgeName{DisplayName: "stub", NetworkID: "stub", BeeperBridgeType: "stub"}
}
func (stubNetwork) GetConfig() (string, any, configupgrade.Upgrader) { return "", nil, nil }
func (stubNetwork) LoadUserLogin(_ context.Context, ul *bridgev2.UserLogin) error {
	ul.Client = stubClient{}
	return nil
}
func (stubNetwork) GetLoginFlows() []bridgev2.LoginFlow { return nil }
func (stubNetwork) CreateLogin(context.Context, *bridgev2.User, string) (bridgev2.LoginProcess, error) {
	return nil, errNoMatrix
}
func (stubNetwork) GetBridgeInfoVersion() (int, int) { return 1, 1 }

type stubClient struct{}

func (stubClient) Connect(context.Context)                               {}
func (stubClient) Disconnect()                                           {}
func (stubClient) IsLoggedIn() bool                                      { return true }
func (stubClient) LogoutRemote(context.Context)                          {}
func (stubClient) IsThisUser(_ context.Context, u networkid.UserID) bool { return u == "100" }
func (stubClient) GetChatInfo(context.Context, *bridgev2.Portal) (*bridgev2.ChatInfo, error) {
	return nil, nil
}
func (stubClient) GetUserInfo(context.Context, *bridgev2.Ghost) (*bridgev2.UserInfo, error) {
	return nil, nil
}
func (stubClient) GetCapabilities(context.Context, *bridgev2.Portal) *event.RoomFeatures {
	return &event.RoomFeatures{}
}
func (stubClient) HandleMatrixMessage(context.Context, *bridgev2.MatrixMessage) (*bridgev2.MatrixMessageResponse, error) {
	return nil, errNoMatrix
}

// member is one Messenger participant the way mautrix-meta hands it over.
func member(uid, name string, fromMe bool, m event.Membership) bridgev2.ChatMember {
	return bridgev2.ChatMember{
		EventSender: bridgev2.EventSender{Sender: networkid.UserID(uid), IsFromMe: fromMe},
		Membership:  m,
		UserInfo:    &bridgev2.UserInfo{Name: ptr.Ptr(name)},
	}
}

func memberList(full bool, ms ...bridgev2.ChatMember) *bridgev2.ChatMemberList {
	out := &bridgev2.ChatMemberList{IsFull: full, MemberMap: bridgev2.ChatMemberMap{}}
	if full {
		out.TotalMemberCount = len(ms)
	}
	for _, m := range ms {
		out.MemberMap.Set(m)
	}
	return out
}

type harness struct {
	t     *testing.T
	ctx   context.Context
	br    *bridgev2.Bridge
	login *bridgev2.UserLogin
	srv   *httptest.Server
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	ctx := context.Background()
	log := zerolog.Nop()
	db, err := dbutil.NewFromConfig("test", dbutil.Config{PoolConfig: dbutil.PoolConfig{
		Type: "sqlite3-fk-wal", URI: "file:" + filepath.Join(t.TempDir(), "bridge.db") + "?_txlock=immediate", MaxOpenConns: 1,
	}}, dbutil.ZeroLogger(log))
	if err != nil {
		t.Fatal(err)
	}
	var cfg bridgeconfig.Config
	if err = yaml.Unmarshal([]byte(bridgeYAML), &cfg); err != nil {
		t.Fatal(err)
	}
	cfg.Bridge.Backfill = cfg.Backfill
	cfg.Bridge.Backfill.Enabled = false
	rec := NewRecorder(db, 30*24*time.Hour)
	br := bridgev2.NewBridge("", db, log, &cfg.Bridge, NewHeadless(rec), stubNetwork{}, commands.NewProcessor)
	if err = br.StartConnectors(ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { br.StopWithTimeout(time.Second); _ = db.Close() })
	user, err := br.GetUserByMXID(ctx, ownerMXID)
	if err != nil {
		t.Fatal(err)
	}
	login, err := user.NewLogin(ctx, &database.UserLogin{ID: "100", RemoteName: "Owner Example"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	rec.ownerID = ownerGhostID(user)
	api := &API{token: "t", bridge: br, user: user, rec: rec}
	srv := httptest.NewServer(api.Routes())
	t.Cleanup(srv.Close)
	return &harness{t: t, ctx: ctx, br: br, login: login, srv: srv}
}

func (h *harness) portal(threadID string) *bridgev2.Portal {
	h.t.Helper()
	p, err := h.br.GetPortalByKey(h.ctx, networkid.PortalKey{ID: networkid.PortalID(threadID), Receiver: h.login.ID})
	if err != nil {
		h.t.Fatal(err)
	}
	return p
}

func (h *harness) create(threadID, name string, typ database.RoomType, members *bridgev2.ChatMemberList) *bridgev2.Portal {
	h.t.Helper()
	p := h.portal(threadID)
	info := &bridgev2.ChatInfo{Type: ptr.Ptr(typ), Members: members}
	if name != "" {
		info.Name = ptr.Ptr(name)
	}
	if err := p.CreateMatrixRoom(h.ctx, h.login, info); err != nil {
		h.t.Fatal(err)
	}
	return p
}

func (h *harness) get(path string, out any) int {
	h.t.Helper()
	req, _ := http.NewRequest("GET", h.srv.URL+path, nil)
	req.Header.Set("Authorization", "Bearer t")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer res.Body.Close()
	if err = json.NewDecoder(res.Body).Decode(out); err != nil {
		h.t.Fatal(err)
	}
	return res.StatusCode
}

type threadResponse struct {
	Thread       threadView   `json:"thread"`
	Members      []memberView `json:"members"`
	MembersKnown bool         `json:"members_known"`
}

func (h *harness) members(threadID string) []memberView {
	h.t.Helper()
	var got threadResponse
	if code := h.get("/thread?id="+threadID, &got); code != 200 {
		h.t.Fatalf("/thread %s: %d", threadID, code)
	}
	if !got.MembersKnown || got.Thread.MemberCount != len(got.Members) {
		h.t.Fatalf("member_count %d but %d members", got.Thread.MemberCount, len(got.Members))
	}
	return got.Members
}

func names(ms []memberView) []string {
	var out []string
	for _, m := range ms {
		out = append(out, m.Name)
	}
	return out
}

func TestGroupMembersIncludeThoseWhoNeverPosted(t *testing.T) {
	h := newHarness(t)
	// A group nobody has written in yet: the member list is all there is.
	h.create("7001", "Weekend Plans", database.RoomTypeGroupDM, memberList(true,
		member("100", "Owner Example", true, event.MembershipJoin),
		member("201", "Cleo Sample", false, event.MembershipJoin),
		member("202", "ana placeholder", false, event.MembershipJoin),
		member("203", "Bo Fixture", false, event.MembershipJoin),
	))
	got := h.members("7001")
	if want := []string{"ana placeholder", "Bo Fixture", "Cleo Sample", "Owner Example"}; !slices.Equal(names(got), want) {
		t.Fatalf("members: %v, want %v", names(got), want)
	}
	if !got[3].IsMe || got[3].ID != "100" || got[0].IsMe {
		t.Fatalf("the account is not the one marked is_me, last: %+v", got)
	}
}

func TestMemberChangesFollowMeta(t *testing.T) {
	h := newHarness(t)
	p := h.create("7002", "Book Club", database.RoomTypeGroupDM, memberList(true,
		member("100", "Owner Example", true, event.MembershipJoin),
		member("201", "Cleo Sample", false, event.MembershipJoin),
		member("202", "Ana Placeholder", false, event.MembershipJoin),
	))
	// LSAddParticipantIdToGroupThread: a partial list, one member added.
	p.ProcessChatInfoChange(h.ctx, bridgev2.EventSender{}, h.login, &bridgev2.ChatInfoChange{
		MemberChanges: memberList(false, member("203", "Bo Fixture", false, event.MembershipJoin)),
	}, time.Now())
	// LSRemoveParticipantFromThread: leave, from join.
	leave := bridgev2.ChatMember{EventSender: bridgev2.EventSender{Sender: "201"}, Membership: event.MembershipLeave, PrevMembership: event.MembershipJoin}
	p.ProcessChatInfoChange(h.ctx, bridgev2.EventSender{}, h.login, &bridgev2.ChatInfoChange{
		MemberChanges: memberList(false, leave),
	}, time.Now())
	if want := []string{"Ana Placeholder", "Bo Fixture", "Owner Example"}; !slices.Equal(names(h.members("7002")), want) {
		t.Fatalf("after add and remove: %v, want %v", names(h.members("7002")), want)
	}
	// A full resync that no longer lists someone takes them out.
	p.UpdateInfo(h.ctx, &bridgev2.ChatInfo{Members: memberList(true,
		member("100", "Owner Example", true, event.MembershipJoin),
		member("203", "Bo Fixture", false, event.MembershipJoin),
	)}, h.login, nil, time.Now())
	if want := []string{"Bo Fixture", "Owner Example"}; !slices.Equal(names(h.members("7002")), want) {
		t.Fatalf("after a full resync: %v, want %v", names(h.members("7002")), want)
	}
}

func TestDMMembersAndThreadSearch(t *testing.T) {
	h := newHarness(t)
	h.create("8001", "", database.RoomTypeDM, &bridgev2.ChatMemberList{
		IsFull: true, OtherUserID: "202",
		MemberMap: bridgev2.ChatMemberMap{
			"100": member("100", "Owner Example", true, event.MembershipJoin),
			"202": member("202", "Ana Placeholder", false, event.MembershipJoin),
		},
	})
	h.create("7001", "Weekend Plans", database.RoomTypeGroupDM, memberList(true,
		member("100", "Owner Example", true, event.MembershipJoin),
		member("202", "Ana Placeholder", false, event.MembershipJoin),
		member("203", "Bo Fixture", false, event.MembershipJoin),
	))
	h.create("7003", "Ana's Birthday", database.RoomTypeGroupDM, memberList(true,
		member("100", "Owner Example", true, event.MembershipJoin),
		member("203", "Bo Fixture", false, event.MembershipJoin),
	))
	if got := names(h.members("8001")); !slices.Equal(got, []string{"Ana Placeholder", "Owner Example"}) {
		t.Fatalf("dm members: %v", got)
	}

	search := func(q string) []string {
		var res struct {
			Threads []threadView `json:"threads"`
		}
		h.get("/threads?q="+q, &res)
		var ids []string
		for _, t := range res.Threads {
			ids = append(ids, t.ID)
		}
		slices.Sort(ids)
		return ids
	}
	// By a member's name (every word, any case) or the thread's.
	if got := search("ana+placeholder"); !slices.Equal(got, []string{"7001", "8001"}) {
		t.Fatalf("q=ana placeholder: %v", got)
	}
	if got := search("ana"); !slices.Equal(got, []string{"7001", "7003", "8001"}) {
		t.Fatalf("q=ana: %v", got)
	}
	if got := search("BO"); !slices.Equal(got, []string{"7001", "7003"}) {
		t.Fatalf("q=BO: %v", got)
	}
	// The account's own name is in every chat, so it matches none.
	if got := search("owner"); len(got) != 0 {
		t.Fatalf("q=owner: %v", got)
	}
	var all struct {
		Threads []threadView `json:"threads"`
	}
	h.get("/threads", &all)
	for _, tv := range all.Threads {
		if tv.MemberCount == 0 {
			t.Fatalf("thread %s has no member_count", tv.ID)
		}
	}
	var missing map[string]string
	if code := h.get("/thread?id=nope", &missing); code != 404 {
		t.Fatalf("unknown thread: %d", code)
	}
}

func TestMemberTableHeadless(t *testing.T) {
	rec, h := newRecorder(t)
	ctx := context.Background()
	room, err := h.BotIntent().CreateRoom(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	ghost := h.FormatGhostMXID("201")
	set := func(key id.UserID, m event.Membership) {
		if _, err := h.BotIntent().SendState(ctx, room, event.StateMember, key.String(),
			&event.Content{Parsed: &event.MemberEventContent{Membership: m}}, now); err != nil {
			t.Fatal(err)
		}
	}
	set(ownerMXID, event.MembershipInvite) // the owner's Matrix user is not a contact
	set(ghost, event.MembershipInvite)
	got, _ := h.GetMembers(ctx, room)
	if len(got) != 1 || got[ghost] == nil || got[ghost].Membership != event.MembershipInvite {
		t.Fatalf("after invite: %+v", got)
	}
	set(ghost, event.MembershipJoin)
	if info, _ := h.GetMemberInfo(ctx, room, ghost); info == nil || info.Membership != event.MembershipJoin {
		t.Fatalf("after join: %+v", info)
	}
	if err = rec.ForgetRoom(ctx, room); err != nil {
		t.Fatal(err)
	}
	if got, _ = h.GetMembers(ctx, room); len(got) != 0 {
		t.Fatalf("a forgotten room keeps members: %+v", got)
	}
}

// A group whose resync carried no participants (mautrix-meta's minimal chat
// info) holds only the account. That is not a member list, and must not read
// as "nobody else is here".
func TestSelfOnlyGroupIsNotAMemberList(t *testing.T) {
	h := newHarness(t)
	h.create("7004", "Just Created", database.RoomTypeGroupDM, memberList(false,
		member("100", "Owner Example", true, event.MembershipJoin),
	))
	var got threadResponse
	h.get("/thread?id=7004", &got)
	if got.MembersKnown || got.Thread.MemberCount != 0 || len(got.Members) != 1 || !got.Members[0].IsMe {
		t.Fatalf("self-only group: %+v", got)
	}
}

// A leave for someone the table does not hold is dropped, and leaves the rest.
func TestLeaveForAnAbsentMemberIsHarmless(t *testing.T) {
	h := newHarness(t)
	p := h.create("7005", "Hikers", database.RoomTypeGroupDM, memberList(true,
		member("100", "Owner Example", true, event.MembershipJoin),
		member("201", "Cleo Sample", false, event.MembershipJoin),
	))
	leave := bridgev2.ChatMember{EventSender: bridgev2.EventSender{Sender: "299"}, Membership: event.MembershipLeave, PrevMembership: event.MembershipJoin}
	p.ProcessChatInfoChange(h.ctx, bridgev2.EventSender{}, h.login, &bridgev2.ChatInfoChange{
		MemberChanges: memberList(false, leave),
	}, time.Now())
	if want := []string{"Cleo Sample", "Owner Example"}; !slices.Equal(names(h.members("7005")), want) {
		t.Fatalf("after an absent member's leave: %v, want %v", names(h.members("7005")), want)
	}
}

// GetMembers carries the ghost's profile, as a homeserver would, so bridgev2
// sees no drift to re-push.
func TestGetMembersCarriesTheGhostProfile(t *testing.T) {
	h := newHarness(t)
	p := h.create("7006", "Profiles", database.RoomTypeGroupDM, memberList(true,
		member("100", "Owner Example", true, event.MembershipJoin),
		member("201", "Cleo Sample", false, event.MembershipJoin),
	))
	got, err := h.br.Matrix.GetMembers(h.ctx, p.MXID)
	if err != nil {
		t.Fatal(err)
	}
	ghost := got[h.br.Matrix.(*Headless).FormatGhostMXID("201")]
	if ghost == nil || ghost.Displayname != "Cleo Sample" || ghost.Membership != event.MembershipJoin {
		t.Fatalf("member content: %+v", ghost)
	}
}

import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { BrowserHost, Html } from "@effect/ui/html";
import { Effect, Layer, Schema, Stream } from "effect";
import "./viewer.ts";

const Profile = Schema.Struct({
  name: Schema.String, origin: Schema.String, trusted: Schema.Array(Schema.String), state: Schema.String, session: Schema.String,
  notice: Schema.String, blocked: Schema.Boolean, control: Schema.String, owner: Schema.String, grants: Schema.Array(Schema.String),
});
const Dashboard = Schema.Struct({ owner: Schema.String, profiles: Schema.Array(Profile), demo: Schema.Boolean });
const Message = UiSchema.TaggedEnum({
  Updated: { data: Dashboard, selected: Schema.String },
  Failed: { reason: Schema.String },
  Refresh: {},
  Select: { name: Schema.String },
  Panel: { value: Schema.String },
  Change: { payload: Schema.String },
});

const changed = (payload: object) => Message.Change({ payload: JSON.stringify(payload) });

class Sync extends Command.Service<Sync>()("browsa/Sync", {
  args: { payload: Schema.String }, success: Message, mode: "queue",
}) {
  static readonly layer = this.toLayer(({ payload }) => Effect.tryPromise(async () => {
    const response = await fetch(payload ? "/api/change" : "/api/state", payload ? {
      method: "POST", headers: { "Content-Type": "application/json", "X-Browsa": "operator" }, body: payload,
    } : {});
    if (!response.ok) throw new Error(String(response.status));
    const data = Schema.decodeUnknownSync(Dashboard)(await response.json());
    const selected = payload ? JSON.parse(payload).name as string : "";
    return Message.Updated({ data, selected });
  }).pipe(Effect.catch(() => Effect.succeed(Message.Failed({ reason: payload
    ? "Couldn’t apply that change. Check the profile, website and current control."
    : "Connection interrupted. Reload to sign in again." })))));
}

const App = Html.component({
  name: "Browsa",
  props: Schema.Struct({}),
  model: Schema.Struct({
    data: Schema.NullOr(Dashboard), selected: Schema.String, panel: Schema.String,
    error: Schema.String, busy: Schema.Boolean,
  }),
  message: Message, restore: false,
}).make({
  init: () => ({ data: null, selected: "", panel: "", error: "", busy: false }),
  subscriptions: () => [Subscription.make("refresh", 0, () => Stream.concat(
    Stream.succeed(Message.Refresh()),
    Stream.map(Stream.tick("2 seconds"), () => Message.Refresh()),
  ))],
  update: {
    Refresh: $ => $.model.busy ? $.model : $.run(Sync.make({ payload: "" })),
    Updated: ($, { data, selected }) => $.evolve({
      data, selected: selected || $.model.selected, panel: selected ? "" : $.model.panel,
      busy: selected ? false : $.model.busy, error: selected || $.model.error.startsWith("Connection") ? "" : $.model.error,
    }),
    Failed: ($, { reason }) => $.evolve({ error: reason, busy: false }),
    Select: ($, { name }) => $.evolve({ selected: name, panel: "", error: "" }),
    Panel: ($, { value }) => $.evolve({ panel: value, error: "" }),
    Change: ($, { payload }) => $.model.busy ? $.model :
      $.evolve({ busy: true, error: "" }).run(Sync.make({ payload })),
  },
  view: (h, m) => {
    const p = m.data?.profiles.find(item => item.name === m.selected) ?? m.data?.profiles[0];
    if (!p || !m.data) return h.p.class("loading").children(m.error || "Opening Browsa…");
    const { name, origin, state, grants } = p;
    const active = !!p.session;
    const human = state === "human";
    const site = origin === "https://workspace.browsa.invalid" ? "Reading list · Local demo" : origin;
    const panel = (value: string) => Message.Panel({ value });
    const action = (label: string, op: string, primary = false) =>
      h.button.class(primary && "primary").disabled(m.busy).on("click", changed({ action: op, name })).children(label);
    const create = m.panel === "create";
    return h.div.class("layout").children(
      h.aside.children(
        h.div.class("brand").children(h.span.class("logo").attr("aria-hidden","true"), "Browsa"),
        h.div.class("directory").children(h.h2("Profiles"), h.button.class("add").attr("aria-label","New profile").on("click",panel("create")).children("+")),
        h.nav.attr("aria-label","Profiles").children(m.data.profiles.map(item =>
          h.button.key(item.name).class("profile", item.name === name && "selected")
            .on("click",Message.Select({ name: item.name })).children(
              h.span.class("avatar").children(item.name[0]?.toUpperCase()), h.span.class("name").children(item.name),
              h.span.class("dot",item.state).attr("title",item.state)))),
        h.div.class("account").children(h.span.class("dot","agent"), h.span(m.data.owner)),
      ),
      h.main.children(
        h.header.children(
          h.div.children(h.h1(name), h.p.class("byline").children([site, ...p.trusted].join(" · "))),
          h.div.class("buttons").children(
            active && action("End session","stop"),
            active && (human ? action("Hand back","return",true) : action("Take control","take",true)),
            !active && state === "idle" && action("Open browser","start",true),
          ),
        ),
        m.error && !m.panel && h.p.class("error").attr("role","alert").children(m.error),
        active && p.notice && h.p.class("hint").attr("role","status").children(p.notice),
        h.section.class("monitor").children(
          h.div.class("bar").children(h.span.class("dot",state), active ? human ? "You have control" : p.owner || "Ready for agent" : state === "idle" ? "Browser closed" : "Starting browser…",
            active && h.span.class("resolution").children("1280 × 720")),
          active && p.blocked
            ? h.div.class("idle-screen").children(h.h2("Page unavailable"),
                human ? h.button.on("click",changed({ action: "home", name, control: p.control })).disabled(m.busy).children("Return home")
                  : h.p("Take control to return to the trusted home page."))
            : active ? h.div.class("screen").children(h.img.key(p.session).attrs({ id: "screen", alt: "Live browser tab",
                tabindex: human ? "0" : "-1", "data-profile": name, "data-session": p.session, "data-control": p.control }))
            : h.div.class("idle-screen").children(h.div.class("illustration").attr("aria-hidden","true").children(h.i(),h.i(),h.i()),
                h.h2(state === "idle" ? "Ready when you are" : "Opening the tab…"),
                h.p(state === "idle" ? "Open this profile yourself or let an agent start a session." : "Connecting to Chromium.")),
        ),
        active && human && !p.owner && h.p.class("hint").children("After handback, any granted identity can claim this tab."),
        active && h.p.class("hint").children(human ? "Click inside the tab to type or scroll. Agent actions are paused. Esc leaves the viewer. Idle tabs close after 30 minutes." : "Watching live. Take control to interact with this tab."),
        h.section.class("permissions").children(
          h.div.class("row").children(h.h2("MCP access"), h.button.on("click",panel("grant")).disabled(m.busy).children("Grant access")),
          grants.length === 0 && h.p.class("muted").children("No identities have access to this profile yet."),
          grants.map(id => h.div.key(id).class("row","grant").children(
            h.span(id), h.button.class("quiet").attr("aria-label","Revoke " + id).on("click",panel(id)).children("Revoke"))),
        ),
      ),
      m.panel !== "" && h.dialog.modal(true).attr("aria-label",create ? "New profile" : "Profile access")
        .on("cancel",panel("")).children(
          h.form.on("submit", ({ entries }) => changed(create
            ? { action: "create", ...Object.fromEntries(entries), trusted: String(Object.fromEntries(entries).trusted ?? "").trim().split(/[,\s]+/).filter(Boolean) }
            : m.panel === "grant" ? { action: "grant", name, ...Object.fromEntries(entries) }
            : { action: "revoke", name, identity: m.panel })).children(
            h.h2(create ? "New profile" : m.panel === "grant" ? "Grant MCP access" : "Revoke access?"),
            create && h.label.children("Profile name",h.input.attrs({ name:"name",required:"",pattern:"[a-z][a-z0-9\\-]{0,47}",placeholder:"research" })),
            create && h.label.children("Website origin",h.input.attrs({ name:"origin",required:"",type:"url",placeholder:"https://example.com" })),
            create && h.label.children("Also trust (optional)", h.input.attrs({name:"trusted",placeholder:"https://login.example.com"})),
            m.panel === "grant" && h.label.children("Cloudflare email or service token client ID",h.input.attrs({name:"identity",required:"",placeholder:m.data.owner})),
            !create && m.panel !== "grant" && h.p("This ends any session held by " + m.panel + " on " + name + "."),
            h.p.class("muted").children(create ? "Use HTTPS origins without paths. Separate additional sites with commas. Agents can read and act on every trusted site." :
              m.panel === "grant" ? "Use the client ID only. Cloudflare Access must also admit this identity." : ""),
            m.error && h.p.class("error").attr("role","alert").children(m.error),
            h.div.class("buttons").children(h.button.attr("type","button").on("click",panel("")).children("Cancel"),
              h.button.class("primary").disabled(m.busy).attr("type","submit").children(create ? "Create profile" : m.panel === "grant" ? "Grant access" : "Revoke")),
          )),
    );
  },
}).pipe(Component.provide(Sync.layer));

Layer.launch(BrowserHost.mount(App, {}, document.getElementById("app")!)).pipe(Effect.runFork);

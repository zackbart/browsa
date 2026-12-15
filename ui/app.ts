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
    if (!m.data) return h.p.class("loading").children(m.error || "Opening Browsa…");
    const p = m.data.profiles.find(item => item.name === m.selected);
    const name = p?.name ?? "";
    const active = !!p?.session;
    const human = p?.state === "human";
    const panel = (value: string) => Message.Panel({ value });
    const action = (label: string, op: string, primary = false) =>
      h.button.class(primary && "primary").disabled(m.busy).on("click", changed({ action: op, name })).children(label);
    const create = m.panel === "create";
    const site = (url: string) => url === "https://workspace.browsa.invalid" ? "Local demo" : new URL(url).host;
    const statuses: Record<string, string> = { idle: "Idle", starting: "Starting", agent: "Active", human: "You", closing: "Closing" };
    return h.main.class(active && "wide").children(
      h.header.children(
        h.h1.children(h.span.class("logo").attr("aria-hidden","true"), "Browsa"),
        h.button.class("add").attr("aria-label","New profile").attr("title","New profile").on("click",panel("create")).children("+"),
      ),
      m.error && !m.panel && h.p.class("error").attr("role","alert").children(m.error),
      h.nav.attr("aria-label","Profiles").children(m.data.profiles.map(item => {
        const open = name === item.name;
        return h.section.key(item.name).children(
          h.button.class("profile").attr("aria-expanded",open ? "true" : "false")
            .on("click",Message.Select({ name: open ? "" : item.name })).children(
              h.span.class("name").children(item.name), h.span.class("site").children(site(item.origin)),
              h.span.class("status").children(h.i.class(item.state), statuses[item.state]), h.span.class("chevron").attr("aria-hidden","true")),
          open && p && h.div.class("detail").children(
            h.div.class("buttons").children(
              h.button.on("click",panel("access")).children("Access"),
              active && action("End session","stop"),
              active && (human ? action("Hand back","return",true) : action("Take control","take",true)),
              !active && item.state === "idle" && action("Open browser","start",true)),
            active && item.notice && h.p.attr("role","status").children(item.notice),
            active && item.blocked
              ? human ? h.button.on("click",changed({ action: "home", name, control: item.control })).disabled(m.busy).children("Return home")
                : h.p("Page unavailable. Take control to return home.")
              : active && h.img.key(item.session).attrs({ id: "screen", alt: "Live browser tab",
                tabindex: human ? "0" : "-1", "data-profile": name, "data-session": item.session, "data-control": item.control }),
            active && human && h.p("Click the tab to type. Esc leaves." + (item.owner ? "" : " Any granted agent can claim this tab after handback.")),
          ),
        );
      })),
      p && m.panel === "access" && h.dialog.modal(true).attr("aria-label","Profile access").on("cancel",panel("")).children(
        h.h2("Access to " + name),
        h.p([site(p.origin), ...p.trusted.map(site)].join(", ")),
        !p.grants.length && h.p("No agents have access."),
        p.grants.map(id => h.div.key(id).class("grant").children(h.span(id),
          h.button.attr("aria-label","Revoke " + id).on("click",panel(id)).children("Revoke"))),
        h.div.class("buttons").children(h.button.on("click",panel("")).children("Done"),
          h.button.class("primary").on("click",panel("grant")).children("Grant access"))),
      m.panel !== "" && m.panel !== "access" && h.dialog.modal(true).attr("aria-label",create ? "New profile" : "Profile access")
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

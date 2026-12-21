import {
  Background, BackgroundVariant, BaseEdge, Controls, EdgeLabelRenderer, Handle, Position, ReactFlow, applyEdgeChanges, applyNodeChanges,
  getBezierPath, useReactFlow, useStore,
  type Connection, type Edge, type EdgeChange, type EdgeProps, type FinalConnectionState, type Node, type NodeChange, type NodeProps,
} from "@xyflow/react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, money, secs, thumbUrl, type Kind, type NodeType, type ProjectNode } from "./api";
import { EditPictureButton } from "./EditImage";
import { FILM_PRESETS, type FilmPreset } from "../src/core/looks";
import { DND_ASSET, DND_NODE } from "./Library";
import { KindIcon } from "./Sig";
import { MediaSlot, ModelSelect, PromptBox, RunButton, StaleNote, useNodeDraft, type NodeDraft } from "./nodeform";
import {
  DESCRIBE_WHAT, TEXT_FIELD, addNode, capabilityOptions, defaultParams, editsOf, idBaseFor, newNodeId, nextPosition, nodeWords, outputKind, placed, retryPatch, sceneNodes,
  isPictureScene, sceneResult, sceneTitle, usedIn, useStudio, type StudioCtx,
} from "./studio";

type StudioNodeData = {
  node: ProjectNode; def?: NodeType; shot?: string; visiting: boolean; result: boolean; canBeResult: boolean;
  /** Which canvas the card was laid out for, so positions aren't carried from one canvas to another. */
  view: string;
};
type SNode = Node<StudioNodeData, "studio">;

const nodeTypes = { studio: memo(StudioNode) };
const edgeTypes = { wire: memo(Wire) };

/** A connection. Click it and a small button appears to remove it; drag either end to plug it in somewhere else. */
function Wire({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, selected, target, targetHandleId }: EdgeProps) {
  const s = useStudio();
  const [path, midX, midY] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  // the button keeps its size on screen however far the canvas is zoomed out
  const zoom = useStore((st) => st.transform[2]);
  const cut = () => {
    if (!targetHandleId) return;
    void s.act(() => api.updateNode(s.project.name, target, { inputs: { [targetHandleId]: null } })).then(s.refresh);
  };
  return (
    <>
      <BaseEdge id={id} path={path} interactionWidth={28} />
      {selected && (
        <EdgeLabelRenderer>
          <button type="button" className="wire-cut nodrag nopan" style={{ transform: `translate(-50%, -50%) translate(${midX}px, ${midY}px) scale(${1 / zoom})` }}
            onClick={cut} aria-label="Remove this connection" title="Remove this connection (or press Delete)">×</button>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

export function Canvas() {
  const s = useStudio();
  const { project, types, scene } = s;
  const selectedId = s.selection?.kind === "node" ? s.selection.id : null;
  const { screenToFlowPosition, fitView } = useReactFlow();
  const [rfNodes, setRfNodes] = useState<SNode[]>([]);
  const [rfEdges, setRfEdges] = useState<Edge[]>([]);

  // which storyboard shot each node makes, so the canvas and the plan read as one thing
  const shotOf = useMemo(() => {
    const m = new Map<string, string>();
    project.storyboard?.shots.forEach((x, i) => {
      const still = project.storyboard!.kind === "still" ? "image" : "still";
      if (x.still.node) m.set(x.still.node, `Shot ${i + 1} ${still}`);
      if (x.clip?.node) m.set(x.clip.node, `Shot ${i + 1} clip`);
    });
    return m;
  }, [project.storyboard]);

  const shown = useMemo(() => sceneNodes(project, scene), [project, scene]);
  const result = sceneResult(project, scene);
  const sceneIsClip = isPictureScene(project, scene);
  const onTimeline = useMemo(() => new Set(project.timeline.clips.map((c) => c.node).filter(Boolean) as string[]), [project.timeline.clips]);

  // rebuild from the project, keeping on-canvas positions (and measured sizes) we already have
  useEffect(() => {
    const pos = placed(project);
    const view = scene ?? "*";
    // nodes visiting from elsewhere (a shared product photo) are parked in a column left of the canvas's own
    // and what those are made from goes one column further left, so the wiring still reads left to right
    const ownIds = project.nodes.filter((n) => shown.ids.has(n.id) && !shown.visiting.has(n.id)).map((n) => n.id);
    const own = ownIds.map((id) => pos[id]!);
    const left = own.length ? Math.min(...own.map((p) => p.x)) : 0;
    const top = own.length ? Math.min(...own.map((p) => p.y)) : 0;
    const byId = new Map(project.nodes.map((n) => [n.id, n]));
    const depth = new Map<string, number>();
    let frontier = ownIds;
    for (let d = 1; frontier.length && d < 12; d++) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const src of Object.values(byId.get(id)?.inputs ?? {})) {
          if (shown.visiting.has(src) && !depth.has(src)) { depth.set(src, d); next.push(src); }
        }
      }
      frontier = next;
    }
    const rows = new Map<number, number>();
    const parked = new Map<string, { x: number; y: number }>();
    // a canvas with nothing of its own (the sound of a shared clip) shows the nodes where they really are
    if (own.length) {
      for (const id of shown.visiting) {
        const d = depth.get(id) ?? 1;
        const row = rows.get(d) ?? 0;
        rows.set(d, row + 1);
        parked.set(id, { x: left - 360 * d, y: top + row * 330 });
      }
    }
    // ...until you move them: a visitor dragged on this canvas stays where you put it, on this canvas only
    const mine = scene ? project.ui.scenePositions?.[scene] ?? {} : {};
    setRfNodes((prev) => project.nodes.filter((n) => shown.ids.has(n.id)).map((n) => {
      const old = prev.find((p) => p.id === n.id && p.data.view === view);
      return {
        ...old,
        id: n.id,
        type: "studio",
        position: old?.position ?? mine[n.id] ?? parked.get(n.id) ?? pos[n.id]!,
        data: {
          view,
          node: n, def: types[n.type], shot: shotOf.get(n.id), visiting: shown.visiting.has(n.id),
          result: scene ? n.id === result : onTimeline.has(n.id),
          canBeResult: sceneIsClip && n.id !== result && !shown.visiting.has(n.id) && (n.kind === "image" || n.kind === "video"),
        },
        selected: n.id === selectedId,
      } as SNode;
    }));
  }, [project, types, selectedId, shotOf, shown, result, scene, sceneIsClip, onTimeline]);

  const edges = useMemo<Edge[]>(() => project.nodes.filter((n) => shown.ids.has(n.id)).flatMap((n) =>
    Object.entries(n.inputs).filter(([, src]) => shown.ids.has(src)).map(([input, src]) => ({
      id: `${src}>${n.id}.${input}`, type: "wire", source: src, sourceHandle: "out", target: n.id, targetHandle: input,
      className: `edge k-${outputKind(project, src) ?? "none"}`,
    }))), [project, shown]);
  useEffect(() => {
    setRfEdges((prev) => edges.map((e) => ({ ...e, selected: prev.find((p) => p.id === e.id)?.selected ?? false })));
  }, [edges]);

  // bring the canvas into view when it changes (another clip opened, a node added)
  const idsKey = `${scene ?? "*"}|${[...shown.ids].sort().join()}`;
  const fitted = useRef("");
  useEffect(() => {
    if (fitted.current === idsKey || !shown.ids.size) return;
    const first = fitted.current === "";
    fitted.current = idsKey;
    const t = setTimeout(() => void fitView({ padding: 0.18, maxZoom: 1, duration: first ? 0 : 250 }), 90);
    return () => clearTimeout(t);
  }, [idsKey, fitView, shown.ids.size]);

  const onNodesChange = useCallback((changes: NodeChange<SNode>[]) => {
    setRfNodes((nds) => applyNodeChanges(changes, nds));
    for (const c of changes) if (c.type === "select" && c.selected) s.select({ kind: "node", id: c.id });
  }, [s.select]);
  const onEdgesChange = useCallback((changes: EdgeChange[]) => setRfEdges((eds) => applyEdgeChanges(changes, eds)), []);

  const onConnect = useCallback((c: Connection) => {
    if (!c.targetHandle) return;
    void s.act(() => api.updateNode(project.name, c.target, { inputs: { [c.targetHandle!]: c.source } })).then(s.refresh);
  }, [project.name, s.act, s.refresh]);

  const isValidConnection = useCallback((c: Connection | Edge) => {
    if (c.source === c.target || !c.targetHandle) return false;
    const target = project.nodes.find((n) => n.id === c.target);
    const want = target && types[target.type]?.inputs[c.targetHandle]?.kind;
    const have = outputKind(project, c.source);
    if (!want || !have) return true;
    return (Array.isArray(want) ? want : [want]).includes(have);
  }, [project, types]);

  const onEdgesDelete = useCallback((deleted: Edge[]) => {
    for (const e of deleted) {
      if (e.targetHandle) void s.act(() => api.updateNode(project.name, e.target, { inputs: { [e.targetHandle!]: null } }));
    }
    s.refresh();
  }, [project.name, s.act, s.refresh]);

  const onNodesDelete = useCallback(async (deleted: SNode[]) => {
    for (const n of deleted) await s.act(() => api.removeNode(project.name, n.id));
    if (deleted.some((n) => n.id === selectedId)) s.select(null);
    s.refresh();
  }, [project.name, selectedId, s.act, s.refresh, s.select]);

  const onNodeDragStop = useCallback((_: unknown, _node: SNode, moved: SNode[]) => {
    void api.setPositions(project.name, Object.fromEntries(moved.map((n) => [n.id, n.position])), scene).catch(() => {});
  }, [project.name, scene]);

  // ---- changing a connection: drag either end of a wire to another dot; let go in empty space to remove it
  const replugged = useRef(true);
  const onReconnectStart = useCallback(() => { replugged.current = false; }, []);
  const onReconnect = useCallback(async (old: Edge, c: Connection) => {
    replugged.current = true;
    if (!old.targetHandle || !c.targetHandle) return;
    if (old.target === c.target) {
      if (old.targetHandle === c.targetHandle && old.source === c.source) return;
      await s.act(() => api.updateNode(project.name, c.target, { inputs: { [old.targetHandle!]: null, [c.targetHandle!]: c.source } }));
    } else {
      // plug it into the new place first, so the node it comes from is never left unconnected in between
      await s.act(() => api.updateNode(project.name, c.target, { inputs: { [c.targetHandle!]: c.source } }));
      await s.act(() => api.updateNode(project.name, old.target, { inputs: { [old.targetHandle!]: null } }));
    }
    s.refresh();
  }, [project.name, s.act, s.refresh]);
  const onReconnectEnd = useCallback((_: unknown, edge: Edge) => {
    if (!replugged.current && edge.targetHandle) {
      void s.act(() => api.updateNode(project.name, edge.target, { inputs: { [edge.targetHandle!]: null } })).then(s.refresh);
    }
    replugged.current = true;
  }, [project.name, s.act, s.refresh]);

  // ---- letting go of a wire somewhere other than exactly on a matching dot
  //  - on a node: it goes into that node's first free input that fits
  //  - pulled out of an input and dropped on another input: the connection moves there
  //  - pulled out of an input and dropped on nothing: the connection is removed
  const onConnectEnd = useCallback(async (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
    if (state.isValid || !state.fromNode || !state.fromHandle) return;
    const under = event.target as Element | null;
    const overNode = under?.closest?.(".react-flow__node")?.getAttribute("data-id") ?? null;
    const dot = under?.closest?.(".react-flow__handle");
    const overInput = state.toHandle?.type === "target" ? { node: state.toHandle.nodeId, input: state.toHandle.id }
      : dot?.classList.contains("target") ? { node: dot.getAttribute("data-nodeid"), input: dot.getAttribute("data-handleid") } : null;
    const say = (kind: string | null) => (kind === "audio" ? "sound" : kind === "text" ? "text" : kind === "image" ? "an image" : kind === "model" ? "a 3D model" : kind ? `a ${kind}` : "that");
    const set = (target: string, inputs: Record<string, string | null>) => s.act(() => api.updateNode(project.name, target, { inputs }));
    /** The first input of `target` that takes what `source` gives and is still free. */
    const freeInput = (source: string, target: string) => {
      const node = project.nodes.find((n) => n.id === target);
      const have = outputKind(project, source);
      const fits = Object.entries(types[node?.type ?? ""]?.inputs ?? {}).filter(([, spec]) => !have || [spec.kind].flat().includes(have));
      const free = fits.find(([name]) => !node!.inputs[name])?.[0];
      if (!free && node) {
        s.notify(fits.length
          ? `Every input of ${node.title} that takes ${say(have)} is in use. Drop the wire on the dot you want to replace.`
          : `${node.title} doesn't take ${say(have)}.`);
      }
      return free;
    };

    const from = state.fromNode.id;
    if (state.fromHandle.type === "source") {
      if (!overNode || overNode === from) return;
      const input = freeInput(from, overNode);
      if (input) await set(overNode, { [input]: from });
      s.refresh();
      return;
    }

    // dragged from an input
    const input = state.fromHandle.id;
    if (!input) return;
    const plugged = project.nodes.find((n) => n.id === from)?.inputs[input];
    if (!plugged) {
      // an empty input dragged back onto the node that should feed it
      if (overNode && overNode !== from && isValidConnection({ source: overNode, target: from, sourceHandle: "out", targetHandle: input })) {
        await set(from, { [input]: overNode });
        s.refresh();
      }
      return;
    }
    // an existing connection pulled out of its input
    if (overNode === plugged && !overInput) return; // let go over the node it comes from: nothing to do
    let to: { node: string; input: string } | null = null;
    if (overInput?.node && overInput.input) to = { node: overInput.node, input: overInput.input };
    else if (overNode && overNode !== plugged) {
      const free = overNode === from ? null : freeInput(plugged, overNode);
      if (!free) return; // dropped back on its own node, or nowhere it fits: leave it as it was
      to = { node: overNode, input: free };
    }
    if (!to) await set(from, { [input]: null });
    else if (to.node === from && to.input === input) return;
    else if (!isValidConnection({ source: plugged, target: to.node, sourceHandle: "out", targetHandle: to.input })) {
      s.notify(`That input doesn't take ${say(outputKind(project, plugged))}.`);
      return;
    } else if (to.node === from) await set(from, { [input]: null, [to.input]: plugged });
    else {
      await set(to.node, { [to.input]: plugged });
      await set(from, { [input]: null });
    }
    s.refresh();
  }, [project, types, isValidConnection, s.act, s.refresh, s.notify]);

  const onDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    const position = screenToFlowPosition({ x: e.clientX, y: e.clientY });
    const asset = e.dataTransfer.getData(DND_ASSET);
    const type = e.dataTransfer.getData(DND_NODE);
    if (asset) await addNode(s, "media.load", { params: { path: asset }, position, wire: false });
    else if (type) await addNode(s, type, { position, wire: false });
    else if (e.dataTransfer.files.length) {
      const uploaded = await s.act(() => api.upload([...e.dataTransfer.files]));
      if (!uploaded) return;
      s.refreshAssets();
      const made: string[] = [];
      for (const [i, a] of uploaded.entries()) {
        const id = newNodeId(project, idBaseFor("media.load", a.path), made);
        made.push(id);
        await s.act(() => api.addNode(project.name, {
          id, type: "media.load", params: { path: a.path }, position: { x: position.x, y: position.y + i * 420 }, ...(scene ? { scene } : {}),
        }));
      }
      s.refresh();
      if (made[0]) s.select({ kind: "node", id: made[0] });
    }
  }, [project, scene, screenToFlowPosition, s]);

  return (
    <div className="canvas" onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; }} onDrop={onDrop}>
      <ReactFlow<SNode>
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        isValidConnection={isValidConnection}
        onNodesDelete={onNodesDelete}
        onEdgesDelete={onEdgesDelete}
        onNodeDragStop={onNodeDragStop}
        edgeTypes={edgeTypes}
        onReconnectStart={onReconnectStart}
        onReconnect={onReconnect}
        onReconnectEnd={onReconnectEnd}
        onConnectEnd={onConnectEnd}
        connectionRadius={34}
        reconnectRadius={16}
        elevateEdgesOnSelect
        onPaneClick={() => s.selection?.kind === "node" && s.select(null)}
        colorMode="dark"
        minZoom={0.15}
        maxZoom={1.5}
        deleteKeyCode={["Backspace", "Delete"]}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={24} size={1.2} color="var(--grid)" />
        <Controls position="bottom-left" showInteractive={false} />
      </ReactFlow>
      {!shown.ids.size && <EmptyCanvas />}
    </div>
  );
}

// ------------------------------------------------------------ an empty canvas asks what the clip should show

const STARTERS: { title: string; hint: string; steps: string[]; kinds: Kind[] }[] = [
  { title: "Describe an image, then bring it to life", hint: "Text → Image → Video. The usual way to a good clip: fix the picture first, then pay for motion.", steps: ["image.generate", "video.generate"], kinds: ["image", "video"] },
  { title: "Describe a video", hint: "Text → Video, in one step.", steps: ["video.generate"], kinds: ["video"] },
  { title: "Describe an image", hint: "Text → Image. A still that stays on screen, with an optional slow zoom.", steps: ["image.generate"], kinds: ["image"] },
  { title: "A person who talks", hint: "Text → Image → Talking photo. They say exactly your script.", steps: ["image.generate", "video.avatar"], kinds: ["image", "video"] },
];

/** Adds a chain of nodes to the open canvas, each wired to the one before. */
async function addChain(s: StudioCtx, steps: string[]) {
  const { project, scene } = s;
  const at = nextPosition(project, scene);
  const made: string[] = [];
  for (const [i, type] of steps.entries()) {
    const id = newNodeId(project, idBaseFor(type), made);
    const ok = await s.act(() => api.addNode(project.name, {
      id, type, params: defaultParams(type, project.format), position: { x: at.x + i * 340, y: at.y }, ...(scene ? { scene } : {}),
    }));
    if (ok === undefined) break;
    const prev = made.at(-1);
    if (prev) {
      const input = Object.entries(s.types[type]?.inputs ?? {}).find(([, spec]) => !spec.more && [spec.kind].flat().includes("image"))?.[0];
      if (input) await s.act(() => api.updateNode(project.name, id, { inputs: { [input]: prev } }));
    }
    made.push(id);
  }
  s.refresh();
  if (made[0]) s.select({ kind: "node", id: made[0] });
}

function EmptyCanvas() {
  const s = useStudio();
  const { project, scene } = s;
  const fileRef = useRef<HTMLInputElement>(null);
  const isClip = isPictureScene(project, scene);
  const isOverlay = !!scene && project.timeline.overlays?.some((o) => o.id === scene);
  if (!scene) {
    return (
      <div className="canvas-empty">
        <div className="starter">
          <h2>Nothing here yet</h2>
          <p className="muted">{project.timeline.clips.length ? "Pick a clip on the timeline to open its canvas." : "Add your first clip on the timeline below. Each clip gets its own canvas up here, where you make what it shows."}</p>
        </div>
      </div>
    );
  }
  if (!isClip) {
    return <div className="canvas-empty"><div className="starter"><h2>{sceneTitle(project, scene)}</h2><p className="muted">Add a node from the left to make this sound.</p></div></div>;
  }
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    const up = await s.act(() => api.upload([...files]));
    if (!up?.[0]) return;
    s.refreshAssets();
    await addNode(s, "media.load", { params: { path: up[0].path } });
  };
  return (
    <div className="canvas-empty">
      <div className="starter">
        <h2>{isOverlay ? "What should cover the video here?" : "What should this clip show?"}</h2>
        {isOverlay && <p className="muted">An overlay sits over the main video for a while, like a close-up. The main video's sound keeps playing under it.</p>}
        <ul className="starter-list">
          {STARTERS.map((st) => (
            <li key={st.title}>
              <button type="button" className="starter-item" onClick={() => void addChain(s, st.steps)}>
                <span className="starter-kinds" aria-hidden="true">{st.kinds.map((k) => <span key={k} className={`kind-dot k-${k}`}><KindIcon kind={k} /></span>)}</span>
                <span className="starter-title">{st.title}</span>
                <span className="starter-hint">{st.hint}</span>
              </button>
            </li>
          ))}
          <li>
            <button type="button" className="starter-item" onClick={() => fileRef.current?.click()}>
              <span className="starter-kinds" aria-hidden="true"><span className="kind-dot"><KindIcon kind="image" /></span></span>
              <span className="starter-title">Use my own photo or video</span>
              <span className="starter-hint">Upload a file, or drag one here from Your media.</span>
            </button>
            <input ref={fileRef} type="file" hidden accept="image/*,video/*" onChange={(e) => void upload(e.target.files)} />
          </li>
        </ul>
      </div>
    </div>
  );
}

// ------------------------------------------------------------ node card

const STATUS_LABEL: Record<ProjectNode["status"], string> = {
  source: "Your file", empty: "Needs a file", ready: "Ready", running: "Generating", "not run": "Not made yet",
};

const optionLabel = (key: string, v: string | number) =>
  key === "duration" ? `${v}s` : key === "view" ? `${String(v)[0]!.toUpperCase()}${String(v).slice(1)}` : key === "detail" ? (v === "standard" ? "Standard detail" : `Ultra ${v}`) : key === "preset" ? FILM_PRESETS[v as FilmPreset]?.title ?? String(v) : key === "what" ? DESCRIBE_WHAT[v] ?? String(v) : String(v);

/** One compact setting on the card (aspect ratio, length, voice…), limited to what the model supports. */
function Chip({ node, form, name, title }: { node: ProjectNode; form: NodeDraft; name: string; title: string }) {
  const s = useStudio();
  const options = capabilityOptions(s, node, form.draft, name) ?? s.types[node.type]?.params.properties?.[name]?.enum ?? null;
  if (!options?.length) return null;
  const value = form.draft[name];
  const list = options.map(String);
  if (value !== undefined && !list.includes(String(value))) list.unshift(String(value));
  const numeric = typeof options[0] === "number";
  return (
    <select className="chip-select nodrag" aria-label={title} title={title} value={value === undefined ? "" : String(value)}
      onChange={(e) => form.set({ [name]: e.target.value === "" ? null : numeric ? Number(e.target.value) : e.target.value })}>
      {value === undefined && <option value="">{title}</option>}
      {list.map((o) => <option key={o} value={o}>{optionLabel(name, o)}</option>)}
    </select>
  );
}

const CHIPS: Record<string, [string, string][]> = {
  "image.generate": [["aspect_ratio", "Shape"]],
  "image.describe": [["what", "What to describe"]],
  "video.generate": [["duration", "Length"], ["aspect_ratio", "Shape"]],
  "video.avatar": [["voice", "Voice"]],
  "video.recast": [["resolution", "Quality"]],
  "audio.speech": [["voice", "Voice"]],
  "video.frame": [["at", "Which frame"]],
  "model.generate": [["detail", "Shape detail"]],
  "model.view": [["view", "Side"]],
  "media.fit": [["mode", "Fill or fit"]],
  "media.film": [["preset", "Style"]],
};

function StudioNode({ data, selected }: NodeProps<SNode>) {
  const s = useStudio();
  const { node, def, shot, visiting, result, canBeResult } = data;
  const form = useNodeDraft(node);
  const [allPorts, setAllPorts] = useState(false);
  const out = node.output;
  // on how many canvases something takes this node
  const reach = usedIn(s.project, node.id).length;
  // a result that no longer matches the settings is still shown, marked out of date: it was paid for
  const stale = !out ? node.previous?.output : undefined;
  const src = out?.file ?? stale?.file ?? (node.type === "media.load" && node.params.path ? String(node.params.path) : "");
  const stats = out?.stats;
  const kind = node.kind;
  const isAudio = kind === "audio";
  const words = nodeWords(node);
  const ports = Object.entries(def?.inputs ?? {});
  // a visiting node is shown for reference: only what it is wired to, no controls
  const visible = ports.filter(([name, spec], i) => (visiting ? !!node.inputs[name]
    : !spec.more || !!node.inputs[name] || allPorts || (i > 0 && !!node.inputs[ports[i - 1]![0]] && /\d$/.test(name))));
  const hidden = visiting ? 0 : ports.length - visible.length;
  const vm = node.type === "video.generate" ? s.videoModels.find((m) => m.id === form.draft.model) : undefined;

  const useOnTimeline = () => {
    const { layout, timeline } = s.project;
    const swap = <T extends { id: string }>(items: T[], info: { id: string; scene: string }[]) =>
      items.map((c) => (info.find((x) => x.id === c.id)?.scene === s.scene ? { ...c, node: node.id, in: undefined, out: undefined } : c));
    void s.act(() => api.setTimeline(s.project.name, {
      clips: swap(timeline.clips, layout.clips), ...(timeline.overlays ? { overlays: swap(timeline.overlays, layout.overlays) } : {}),
    })).then(s.refresh);
  };

  return (
    <div className={`snode k-${kind ?? "none"} st-${node.status.replace(" ", "-")} ${selected ? "is-selected" : ""} ${visiting ? "is-visiting" : ""}`}>
      <div className="snode-head">
        <span className="kind-dot" aria-hidden="true">{kind ? <KindIcon kind={kind} /> : null}</span>
        <span className="snode-title">{node.type === "media.load" ? String(node.params.label ?? def?.title ?? "Your media") : node.title}</span>
        {result && <span className="result-flag" title="This is what the clip shows on the timeline">On timeline</span>}
        {canBeResult && <button type="button" className="link-btn nodrag" onClick={useOnTimeline} title="Show this node's result in the clip">Use in clip</button>}
      </div>

      {node.status === "empty" ? <MediaSlot node={node} /> : kind === "text" ? (
        <div className={`snode-words nodrag nowheel ${stale ? "is-stale" : ""} ${words ? "" : "is-empty"}`}>
          {stale && <span className="snode-badge stale">Out of date</span>}
          {words ?? "The description appears here. Connect this node to an image or video node to add it to that prompt."}
        </div>
      ) : (
        <div className={`snode-media ${isAudio ? "is-audio" : ""} ${stale ? "is-stale" : ""}`}>
          {stale && <span className="snode-badge stale">Out of date</span>}
          {src ? <img src={thumbUrl(src, 320)} alt="" loading="lazy" draggable={false}
            onError={kind === "model" ? (e) => { e.currentTarget.style.visibility = "hidden"; } : undefined} />
            : <div className={isAudio ? "snode-placeholder wave" : "snode-placeholder"} aria-hidden="true" />}
          {out && out.kind !== "image" && out.duration ? <span className="snode-badge num">{secs(out.duration)}</span> : null}
          {kind === "model" && <span className="snode-badge sound" title="A 3D model. Select it to turn it around in the preview, or add 3D → Image to use a side of it in a picture or video.">3D</span>}
          {kind === "video" && <span className="snode-badge sound" title={node.gives.includes("audio") ? "This video has its own sound" : "This video has no sound of its own"}>{node.gives.includes("audio") ? "with sound" : "silent"}</span>}
          {(node.take_count ?? 0) > 1 && <span className="snode-badge take-count" title="Versions this node has made. Select it to compare them and pick one.">{node.take_count} takes</span>}
          {editsOf(node.params).length > 0 && (
            <span className="snode-badge edit-count" title="This picture was changed with Edit picture. Every version is kept: open Edit to see them.">
              {editsOf(node.params).length} {editsOf(node.params).length === 1 ? "edit" : "edits"}
            </span>
          )}
          {(visiting || reach > 1) && (
            <span className="snode-badge from" title={reach > 1 ? `Used in ${usedIn(s.project, node.id).join(", ")}. A change here reaches all of them.` : undefined}>
              {visiting ? (node.scene ? `from ${sceneTitle(s.project, node.scene)}` : "shared") : "used"}{reach > 1 ? ` in ${reach} clips` : ""}
            </span>
          )}
        </div>
      )}

      {visible.length > 0 && (
        <ul className="ports">
          {visible.map(([name, spec]) => {
            const k = [spec.kind].flat()[0]!;
            return (
              <li key={name} className={node.inputs[name] ? "port connected" : "port"}>
                <Handle type="target" position={Position.Left} id={name} className={`handle k-${k}`} />
                <span className="port-kind" aria-hidden="true">{[spec.kind].flat().map((x) => <KindIcon key={x} kind={x} />)}</span>
                <span>{spec.label}</span>
                {!node.inputs[name] && <span className="port-opt">{spec.optional ? "optional" : "connect one"}</span>}
              </li>
            );
          })}
          {hidden > 0 && <li className="port more"><button type="button" className="link-btn nodrag" onClick={() => setAllPorts(true)}>{hidden} more {hidden === 1 ? "input" : "inputs"}</button></li>}
        </ul>
      )}

      {!visiting && stale && <StaleNote node={node} />}

      {!visiting && TEXT_FIELD[node.type] && <PromptBox node={node} form={form} rows={node.type === "media.text" || node.type === "image.describe" ? 2 : 4} />}

      {!visiting && def && (def.paid || CHIPS[node.type]) && (
        <div className="snode-chips">
          {def.paid && <ModelSelect node={node} form={form} compact />}
          {(CHIPS[node.type] ?? []).map(([name, title]) => <Chip key={name} node={node} form={form} name={name} title={title} />)}
          {vm?.always_audio && <span className="chip-check" title="This model always makes sound with the video">With sound</span>}
          {vm?.audio && !vm.always_audio && (
            <label className="chip-check nodrag" title="The model also makes sound and speech. Costs more.">
              <input type="checkbox" checked={!!form.draft.generate_audio} onChange={(e) => form.set({ generate_audio: e.target.checked })} />
              Sound
            </label>
          )}
        </div>
      )}

      <div className="snode-foot">
        {!visiting && (node.status === "not run" || node.status === "running") ? <RunButton node={node} small /> : (
          <span className="status"><span className="dot" aria-hidden="true" />{STATUS_LABEL[node.status]}</span>
        )}
        {!visiting && node.status === "ready" && (def?.paid || editsOf(node.params).length > 0) && (
          <button type="button" className="link-btn nodrag" onClick={() => form.set(retryPatch(form.draft))}
            title={editsOf(node.params).length ? "The last edit again, a new try" : "Same settings, a new try"}>Try again</button>
        )}
        {!visiting && <EditPictureButton node={node} small />}
        <span className="snode-foot-right">
          {stats?.cost ? <span className="num cost">{money(stats.cost)}</span> : null}
          {shot && <span className="shot-badge">{shot}</span>}
        </span>
      </div>
      <Handle type="source" position={Position.Right} id="out" className={`handle out k-${kind ?? "none"}`} />
    </div>
  );
}

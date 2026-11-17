import {
  Background, BackgroundVariant, Controls, Handle, Position, ReactFlow, applyEdgeChanges, applyNodeChanges, useReactFlow,
  type Connection, type Edge, type EdgeChange, type Node, type NodeChange, type NodeProps,
} from "@xyflow/react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { api, money, secs, thumbUrl, type NodeType, type ProjectNode } from "./api";
import { DND_ASSET, DND_NODE } from "./Sidebar";
import { KindIcon, Signature } from "./Sig";
import { autoLayout, defaultParams, idBaseFor, newNodeId, nodeSummary, outputKind, useStudio } from "./studio";

type StudioNodeData = { node: ProjectNode; def?: NodeType; shot?: string };
type SNode = Node<StudioNodeData, "studio">;

const nodeTypes = { studio: memo(StudioNode) };

export function Canvas() {
  const s = useStudio();
  const { project, types } = s;
  const selectedId = s.selection?.kind === "node" ? s.selection.id : null;
  const { screenToFlowPosition } = useReactFlow();
  const [rfNodes, setRfNodes] = useState<SNode[]>([]);
  const [rfEdges, setRfEdges] = useState<Edge[]>([]);

  // rebuild from the project, keeping on-canvas positions (and measured sizes) we already have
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

  useEffect(() => {
    const auto = autoLayout(project);
    setRfNodes((prev) => project.nodes.map((n) => {
      const old = prev.find((p) => p.id === n.id);
      return {
        ...old,
        id: n.id,
        type: "studio",
        position: old?.position ?? project.ui.positions?.[n.id] ?? auto[n.id]!,
        data: { node: n, def: types[n.type], shot: shotOf.get(n.id) },
        selected: n.id === selectedId,
      } as SNode;
    }));
  }, [project, types, selectedId, shotOf]);

  const edges = useMemo<Edge[]>(() => project.nodes.flatMap((n) =>
    Object.entries(n.inputs).map(([input, src]) => {
      const srcType = project.nodes.find((x) => x.id === src)?.type ?? "";
      return {
        id: `${src}>${n.id}.${input}`, source: src, sourceHandle: "out", target: n.id, targetHandle: input,
        className: `edge cat-${types[srcType]?.category ?? "source"}`,
      };
    })), [project, types]);
  useEffect(() => {
    setRfEdges((prev) => edges.map((e) => ({ ...e, selected: prev.find((p) => p.id === e.id)?.selected ?? false })));
  }, [edges]);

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
    void api.setPositions(project.name, Object.fromEntries(moved.map((n) => [n.id, n.position]))).catch(() => {});
  }, [project.name]);

  const onDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    const position = screenToFlowPosition({ x: e.clientX, y: e.clientY });
    const asset = e.dataTransfer.getData(DND_ASSET);
    const type = e.dataTransfer.getData(DND_NODE);
    let id: string | undefined;
    if (asset) {
      id = newNodeId(project, idBaseFor("media.load", asset));
      if (!(await s.act(() => api.addNode(project.name, { id: id!, type: "media.load", params: { path: asset }, position })))) return;
    } else if (type) {
      id = newNodeId(project, idBaseFor(type));
      if (!(await s.act(() => api.addNode(project.name, { id: id!, type, params: defaultParams(type), position })))) return;
    } else if (e.dataTransfer.files.length) {
      const uploaded = await s.act(() => api.upload([...e.dataTransfer.files]));
      if (!uploaded) return;
      s.refreshAssets();
      for (const [i, a] of uploaded.entries()) {
        id = newNodeId(project, idBaseFor("media.load", a.path) + (i ? `_${i}` : ""));
        await s.act(() => api.addNode(project.name, { id: id!, type: "media.load", params: { path: a.path }, position: { x: position.x, y: position.y + i * 300 } }));
      }
    }
    s.refresh();
    if (id) s.select({ kind: "node", id });
  }, [project, screenToFlowPosition, s]);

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
        onPaneClick={() => s.select(null)}
        colorMode="dark"
        fitView
        fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
        minZoom={0.2}
        maxZoom={2}
        deleteKeyCode={["Backspace", "Delete"]}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="var(--grid)" />
        <Controls position="bottom-left" showInteractive={false} />
      </ReactFlow>
      {!project.nodes.length && (
        <div className="canvas-empty">
          <p>Drag a photo, video or sound from Your media onto the canvas, or start from a template.</p>
        </div>
      )}
    </div>
  );
}

const STATUS_LABEL: Record<ProjectNode["status"], string> = {
  source: "Source", ready: "Ready", running: "Generating", "not run": "Not run yet",
};

function StudioNode({ data, selected }: NodeProps<SNode>) {
  const { node, def, shot } = data;
  const cat = def?.category ?? "source";
  const out = node.output;
  const src = out?.file ?? (node.type === "media.load" ? String(node.params.path ?? "") : "");
  const stats = out?.stats;
  const isAudio = node.kind === "audio";
  return (
    <div className={`snode cat-${cat} st-${node.status.replace(" ", "-")} ${selected ? "is-selected" : ""}`}>
      <div className="snode-head">
        <span className="snode-title">{def?.title ?? node.type}</span>
        <span className="snode-id">{node.id}</span>
      </div>
      <div className="snode-sig"><Signature takes={node.takes} gives={node.gives} /></div>
      {def && Object.keys(def.inputs).length > 0 && (
        <ul className="ports">
          {Object.entries(def.inputs).map(([name, spec]) => (
            <li key={name} className={node.inputs[name] ? "port connected" : "port"}>
              <Handle type="target" position={Position.Left} id={name} className={`handle cat-in`} />
              <span className="port-kind" title={`Takes ${[spec.kind].flat().join(" or ")}`}>
                {[spec.kind].flat().map((k) => <KindIcon key={k} kind={k} />)}
              </span>
              <span>{name}</span>
              {!spec.optional && !node.inputs[name] && <span className="port-req" title="Required">needs input</span>}
            </li>
          ))}
        </ul>
      )}
      <div className={`snode-media ${isAudio ? "is-audio" : ""}`}>
        {src ? <img src={thumbUrl(src, 220)} alt="" loading="lazy" draggable={false} />
          : <div className={isAudio ? "snode-placeholder wave" : "snode-placeholder"} aria-hidden="true" />}
        {out && out.kind !== "image" && out.duration ? <span className="snode-badge num">{secs(out.duration)}</span> : null}
      </div>
      <p className="snode-summary">{nodeSummary(node)}</p>
      <div className="snode-foot">
        <span className="status"><span className="dot" aria-hidden="true" />{STATUS_LABEL[node.status]}</span>
        {stats?.cost ? <span className="num cost">{money(stats.cost)}</span> : null}
        {stats?.seconds && def?.paid ? <span className="num muted">{secs(stats.seconds)}</span> : null}
        {shot && <span className="shot-badge">{shot}</span>}
      </div>
      <Handle type="source" position={Position.Right} id="out" className="handle out" />
    </div>
  );
}

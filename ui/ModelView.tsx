import { useEffect, useState } from "react";
import { mediaUrl, thumbUrl } from "./api";

/** Loaded the first time a 3D model is shown, so the rest of the editor doesn't wait for three.js. */
let viewer: Promise<unknown> | null = null;
const loadViewer = () => (viewer ??= import("@google/model-viewer"));

/**
 * A 3D model (.glb) you can turn around with the pointer and zoom into; it turns slowly by itself
 * until touched. Its front picture shows while it loads.
 */
export function ModelView({ file, label, className }: { file: string; label: string; className?: string }) {
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    loadViewer().then(() => alive && setReady(true), () => alive && setFailed(true));
    return () => { alive = false; };
  }, []);
  if (failed) return <img className={className} src={thumbUrl(file, 640)} alt={label} />;
  if (!ready) return <img className={className} src={thumbUrl(file, 640)} alt="" />;
  return (
    <model-viewer
      key={file} className={className ? `model-view ${className}` : "model-view"} src={mediaUrl(file)} poster={thumbUrl(file, 640)} alt={label}
      camera-controls="" auto-rotate="" touch-action="pan-y" shadow-intensity="0.8" exposure="1" interaction-prompt="none"
    />
  );
}

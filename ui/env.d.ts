declare module "*.css";

/** Google's <model-viewer> web component (ui/ModelView.tsx), as JSX sees it. */
declare namespace React {
  namespace JSX {
    interface IntrinsicElements {
      "model-viewer": React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement> & {
        src?: string; poster?: string; alt?: string; "camera-controls"?: string; "auto-rotate"?: string;
        "shadow-intensity"?: string; exposure?: string; "environment-image"?: string; "interaction-prompt"?: string;
        "touch-action"?: string; reveal?: string; loading?: string;
      };
    }
  }
}

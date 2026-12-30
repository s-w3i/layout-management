import { Trash2 } from "lucide-react";
import { useId, useRef, useState } from "react";
import { api } from "./api";

type Props = {
  system: "ASRS" | "AMR";
  id: string;
  archive?: boolean;
  label: string;
  disabled?: boolean;
  onDeleted: () => void;
};

export function DeleteRun({ system, id, label, archive, disabled, onDeleted }: Props) {
  const item = archive ? "archive" : "run";
  const url = archive
    ? `/api/reslotting/${system.toLowerCase()}/period?id=${encodeURIComponent(id)}`
    : `/api/${system.toLowerCase()}/runs/${encodeURIComponent(id)}`;
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function remove() {
    setPending(true);
    setError("");
    try {
      await api(url, { method: "DELETE" });
      dialog.current?.close();
      onDeleted();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="button delete-run"
        disabled={disabled || pending}
        onClick={() => {
          setError("");
          dialog.current?.showModal();
        }}
      >
        <Trash2 size={15} aria-hidden="true" /> Delete {item}
      </button>
      <dialog
        ref={dialog}
        className="help-dialog delete-run-dialog"
        aria-labelledby={title}
        onCancel={(event) => { if (pending) event.preventDefault(); }}
      >
        <div className="dialog-inner">
          <h2 id={title}>Delete this {system} {item}?</h2>
          <strong>{label}</strong>
          {archive ? (
            <p>
              This permanently deletes the saved simulation result, its layout
              snapshots and any performance comparison. Your active layout,
              inventory, order history and other results stay unchanged.
            </p>
          ) : (
            <p>
              This permanently deletes the run, its utilization history and{" "}
              {system === "ASRS"
                ? "all simulated stock events, tasks and confirmations."
                : "all saved results, robot logs and telemetry."}{" "}
              Your warehouse layout, original orders and other runs will stay saved.
            </p>
          )}
          {error && <div className="notice notice-error" role="alert">{error}</div>}
          <div className="dialog-actions">
            <button type="button" className="button" disabled={pending}
              onClick={() => dialog.current?.close()}>
              Cancel
            </button>
            <button type="button" className="button confirm-delete-run" disabled={disabled || pending}
              onClick={() => void remove()}>
              {pending ? "Deleting…" : "Delete permanently"}
            </button>
          </div>
        </div>
      </dialog>
    </>
  );
}

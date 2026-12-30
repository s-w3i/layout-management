import { Trash2 } from "lucide-react";
import { useId, useRef, useState } from "react";
import { api } from "./api";

type Props = {
  system: "ASRS" | "AMR";
  id: string;
  label: string;
  disabled?: boolean;
  onDeleted: () => void;
};

export function DeleteRun({ system, id, label, disabled, onDeleted }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function remove() {
    setPending(true);
    setError("");
    try {
      await api(`/api/${system.toLowerCase()}/runs/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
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
        <Trash2 size={15} aria-hidden="true" /> Delete run
      </button>
      <dialog
        ref={dialog}
        className="help-dialog delete-run-dialog"
        aria-labelledby={title}
        onCancel={(event) => { if (pending) event.preventDefault(); }}
      >
        <div className="dialog-inner">
          <h2 id={title}>Delete this {system} run?</h2>
          <strong>{label}</strong>
          <p>
            This permanently deletes the run, its utilization history and{" "}
            {system === "ASRS"
              ? "all simulated stock events, tasks and confirmations."
              : "all saved results, robot logs and telemetry."}{" "}
            Your warehouse layout, original orders and other runs will stay saved.
          </p>
          {error && <div className="notice notice-error" role="alert">{error}</div>}
          <div className="dialog-actions">
            <button type="button" className="button" disabled={pending}
              onClick={() => dialog.current?.close()}>
              Cancel
            </button>
            <button type="button" className="button confirm-delete-run" disabled={pending}
              onClick={() => void remove()}>
              {pending ? "Deleting…" : "Delete permanently"}
            </button>
          </div>
        </div>
      </dialog>
    </>
  );
}

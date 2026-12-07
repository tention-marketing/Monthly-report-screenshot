/**
 * The one Back control used by every screen below Clients: "← Parent", top-left, in the existing green text-button
 * style the client page already used ("← Clients"). It only navigates; screens that hold unsaved or running work pass
 * an `onBack` that asks first.
 */
export function BackNavigation({ label, onBack, disabled = false }: { label: string; onBack(): void; disabled?: boolean }) {
  return <nav className="back-navigation" aria-label="Back navigation">
    <button type="button" className="text-button" data-back-navigation="" disabled={disabled} onClick={onBack}>← {label}</button>
  </nav>;
}

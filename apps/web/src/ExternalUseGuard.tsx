import { useState, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import type { ItemDto } from "@hibiki/contracts";
import { Button, Modal } from "./WorkspaceUi";
import { externalUseItems, sortedUses, useStateLabel, type ExternalUseItem } from "./external-use";

/** Projects of connected services, published first; each link opens the project in its service. */
export function ExternalUseList({ items }: { items: ExternalUseItem[] }) {
  const many = items.length > 1;
  return <div className="external-use-list">
    {items.map(item => <section key={item.itemId}>
      {many && <h3>{item.title}</h3>}
      <ul>
        {sortedUses(item.uses).map(use => <li key={use.consumer + "\n" + use.projectId}>
          <a href={use.url} target="_blank" rel="noopener noreferrer">
            <span className="external-use-project"><b>{use.consumerTitle}</b> · {use.projectTitle}</span>
            <ExternalLink size={13} aria-hidden="true" />
          </a>
          <span className={`ds-pill ${use.state === "published" ? "warn" : ""}`}>{useStateLabel(use.state)}</span>
        </li>)}
      </ul>
    </section>)}
  </div>;
}

export function ExternalUseWarning({ items, action }: { items: ExternalUseItem[]; action: string }) {
  const published = items.some(item => item.uses.some(use => use.state === "published"));
  return <div className="external-use-warning" role="alert">
    <p>{items.length > 1 ? "Записи используются" : "Запись используется"} в других сервисах.
      {" "}{action} может оставить {published ? "опубликованные проекты" : "проекты"} без звука или видео.</p>
    <ExternalUseList items={items} />
  </div>;
}

/**
 * Confirmation before changing records that connected services use. The action runs first
 * without acknowledgement unless the record's uses are already known; an external_use
 * refusal opens the dialog, and «… всё равно» repeats the action with the acknowledgement.
 */
export function useExternalUseGuard(title: string, confirmLabel: string) {
  const [pending, setPending] = useState<{ items: ExternalUseItem[]; answer: (yes: boolean) => void }>();
  const ask = (items: ExternalUseItem[]) => new Promise<boolean>(resolve => setPending({
    items, answer: yes => { setPending(undefined); resolve(yes); },
  }));
  async function run<T>(action: (acknowledged: boolean) => Promise<T>, known: ExternalUseItem[] = []): Promise<T | undefined> {
    if (known.length && !await ask(known)) return undefined;
    try {
      return await action(known.length > 0);
    } catch (error) {
      const items = externalUseItems(error);
      if (!items?.length || known.length) throw error;
      if (!await ask(items)) return undefined;
      return action(true);
    }
  }
  const dialog: ReactNode = pending && <Modal title={title} close={() => pending.answer(false)}>
    <ExternalUseWarning items={pending.items} action="Изменение" />
    <div className="modal-actions">
      <Button className="subtle" onClick={() => pending.answer(false)}>Отмена</Button>
      <Button className="danger" onClick={() => pending.answer(true)}>{confirmLabel}</Button>
    </div>
  </Modal>;
  return { run, dialog };
}

/** «Используется в» block of the record details. */
export function ExternalUsesPanel({ item }: { item: Pick<ItemDto, "id" | "title" | "externalUses"> }) {
  if (!item.externalUses?.length) return null;
  return <section className="external-uses-panel" aria-label="Используется в других сервисах">
    <h3>Используется в</h3>
    <ExternalUseList items={[{ itemId: item.id, title: item.title, uses: item.externalUses }]} />
    <p className="drawer-hint">Удаление, замена источника и смена видеоряда спросят подтверждение.</p>
  </section>;
}

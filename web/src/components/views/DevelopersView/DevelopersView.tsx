import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useMember } from '../../../hooks/useMember';
import { roleWord } from '../../../lib/roles';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { ApiKeysPanel } from '../ApiKeysPanel/ApiKeysPanel';
import { WebhooksPanel } from '../WebhooksPanel/WebhooksPanel';

/** Settings, Developers: API keys for partner systems and webhooks that announce issued and revoked certificates. Owners only. */
export function DevelopersView() {
  useDocumentTitle('Settings: developers');
  const me = useMember();
  const gate = me.can('developers');
  if (!gate.ok)
    return (
      <StateBlock kind="empty" title={gate.reason}>
        <p>Ask an owner of {me.orgName} for a key or a webhook. Your role is {roleWord(me.role)}.</p>
      </StateBlock>
    );
  return (
    <div className="sett">
      <ApiKeysPanel />
      <WebhooksPanel />
    </div>
  );
}

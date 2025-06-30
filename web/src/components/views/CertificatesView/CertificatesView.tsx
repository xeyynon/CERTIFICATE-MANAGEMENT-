import { useSearchParams } from 'react-router';
import { listCertificates } from '../../../api/batches';
import { listEvents } from '../../../api/events';
import { useCertificateActions } from '../../../hooks/useCertificateActions';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useMember } from '../../../hooks/useMember';
import { useLoad } from '../../../hooks/useLoad';
import { usePagedList } from '../../../hooks/usePagedList';
import { filtersQuery, hasFilters, readFilters, type CertFilters } from '../../../lib/certFilters';
import { Button } from '../../atoms/Button/Button';
import { ButtonLink } from '../../atoms/ButtonLink/ButtonLink';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { ListFooter } from '../../molecules/ListFooter/ListFooter';
import { PageHeader } from '../../molecules/PageHeader/PageHeader';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { CertificateFilters } from '../../organisms/CertificateFilters/CertificateFilters';
import { CertificateTable } from '../../organisms/CertificateTable/CertificateTable';
import { RevokeDialog } from '../../organisms/RevokeDialog/RevokeDialog';

/** Every certificate of the organisation: search by name or e-mail, filter by event, role and status. */
export function CertificatesView() {
  useDocumentTitle('Certificates');
  const canAct = useMember().can('issue').ok;
  const [params, setParams] = useSearchParams();
  const filters = readFilters(params);
  const query = filtersQuery(filters);
  const queryKey = new URLSearchParams(query).toString();
  const events = useLoad('cert-filter-events', (s) => listEvents(null, s));
  const certs = usePagedList(`certs?${queryKey}`, (c, s) => listCertificates(query, c, s));
  const actions = useCertificateActions((c) => certs.patchItem((x) => x.id === c.id, () => c));
  const filtered = hasFilters(filters);

  const apply = (f: CertFilters) => setParams(filtersQuery(f));

  return (
    <>
      <PageHeader title="Certificates">
        <p>
          {canAct
            ? 'Find a certificate to copy its verify link, resend its e-mail or revoke it.'
            : 'Find a certificate to copy its verify link. Resending and revoking are for owners and issuers.'}
        </p>
      </PageHeader>
      <CertificateFilters key={queryKey} value={filters} events={events.result.state === 'ok' ? events.result.data.items : []} onApply={apply} onClear={() => setParams({})} />
      <FormAlert message={events.result.state === 'error' ? "The event list couldn't be loaded, so filtering by event is not available right now." : null} />
      {certs.list.state === 'loading' && <StateBlock kind="loading" title="Searching…" />}
      {certs.list.state === 'error' && <ErrorBlock what="certificates" error={certs.list.error} onRetry={certs.reload} />}
      {certs.list.state === 'ok' && certs.list.items.length === 0 && filtered && (
        <StateBlock kind="empty" title="No certificates match" action={<Button onClick={() => setParams({})}>Clear the filters</Button>}>
          <p>Nothing matches these filters. The name search looks at the holder's name and e-mail address.</p>
        </StateBlock>
      )}
      {certs.list.state === 'ok' && certs.list.items.length === 0 && !filtered && (
        <StateBlock kind="empty" title="No certificates yet" action={<ButtonLink to="/issue" variant="primary">Issue certificates</ButtonLink>}>
          <p>Certificates appear here once you issue a run.</p>
        </StateBlock>
      )}
      {certs.list.state === 'ok' && certs.list.items.length > 0 && (
        <>
          <CertificateTable
            certificates={certs.list.items}
            showEvent
            origin={window.location.origin}
            notes={actions.notes}
            resending={actions.resending}
            onResend={(c) => void actions.resend(c)}
            onRevoke={actions.setRevoking}
            canAct={canAct}
          />
          <ListFooter shown={certs.list.items.length} noun={['certificate', 'certificates']} hasMore={!!certs.list.nextCursor} more={certs.list.more} onMore={certs.loadMore} />
        </>
      )}
      <RevokeDialog certificate={actions.revoking} onClose={() => actions.setRevoking(null)} onRevoke={actions.revoke} />
    </>
  );
}

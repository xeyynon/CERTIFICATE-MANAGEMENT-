import { Navigate, useNavigate, useSearchParams } from 'react-router';
import { createOrganisation, type OrganisationInput } from '../../../api/session';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useSession } from '../../../hooks/useSession';
import { errorSentence } from '../../../lib/errors';
import { PageHeader } from '../../molecules/PageHeader/PageHeader';
import { OrganisationForm } from '../../organisms/OrganisationForm/OrganisationForm';

/** First step after sign-up, or ?new=1 from Settings to add another organisation. */
export function OnboardingView() {
  const [params] = useSearchParams();
  const another = params.get('new') === '1';
  useDocumentTitle(another ? 'Add an organisation' : 'Set up your organisation');
  const { session, refresh, expire } = useSession();
  const navigate = useNavigate();

  if (!another && session.state === 'signed-in' && session.me.organisation) return <Navigate to="/" replace />;

  const submit = async (input: OrganisationInput) => {
    const r = await createOrganisation(input);
    if (r.ok) {
      await refresh();
      navigate('/', { replace: true });
      return null;
    }
    if (r.error.status === 401) {
      expire();
      return null;
    }
    return `Couldn't create the organisation. ${errorSentence(r.error)}`;
  };

  return (
    <>
      <PageHeader title={another ? 'Add an organisation' : 'Set up your organisation'}>
        <p>
          {another
            ? 'The new organisation becomes the active one. Switch between them in Settings.'
            : 'The organisation issues the certificates: a club, company, college, community or yourself.'}
        </p>
      </PageHeader>
      <OrganisationForm idPrefix="org" submitLabel="Create organisation" onSubmit={submit} />
    </>
  );
}

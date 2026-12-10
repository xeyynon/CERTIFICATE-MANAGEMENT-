import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { ButtonLink } from '../../atoms/ButtonLink/ButtonLink';
import { PageHeader } from '../../molecules/PageHeader/PageHeader';

export function NotFoundView() {
  useDocumentTitle('Page not found');
  return (
    <>
      <PageHeader title="Page not found">
        <p>This address doesn't match any page. It may have been typed wrong or moved.</p>
      </PageHeader>
      <ButtonLink to="/" variant="primary">
        Go to Home
      </ButtonLink>
    </>
  );
}

import { useState } from 'react';
import { useNavigate } from 'react-router';
import { cancelInvite, changeRole, createInvite, listInvites, listMembers, removeMember, type Invite, type Member } from '../../../api/team';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useLoad } from '../../../hooks/useLoad';
import { useMember } from '../../../hooks/useMember';
import { useSession } from '../../../hooks/useSession';
import { errorSentence } from '../../../lib/errors';
import { formatDate } from '../../../lib/format';
import { roleWord, type MemberRole } from '../../../lib/roles';
import { Button } from '../../atoms/Button/Button';
import { ConfirmDialog } from '../../molecules/ConfirmDialog/ConfirmDialog';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { InviteForm } from '../../organisms/InviteForm/InviteForm';
import { MemberTable } from '../../organisms/MemberTable/MemberTable';
import { RoleChoices } from '../../organisms/RoleChoices/RoleChoices';

/** Settings, Members: who is in the organisation, their roles, and invitations. Owners only. */
export function MembersView() {
  useDocumentTitle('Settings: members');
  const me = useMember();
  const gate = me.can('members');
  if (!gate.ok)
    return (
      <StateBlock kind="empty" title={gate.reason}>
        <p>Ask an owner of {me.orgName} to invite people or change roles. Your role is {roleWord(me.role)}.</p>
      </StateBlock>
    );
  return <Members />;
}

function Members() {
  const me = useMember();
  const { refresh: refreshSession, expire } = useSession();
  const navigate = useNavigate();
  const data = useLoad('members', async (signal) => {
    const [m, i] = await Promise.all([listMembers(signal), listInvites(signal)]);
    if (!m.ok) return m;
    if (!i.ok) return i;
    return { ok: true as const, data: { members: m.data, invites: i.data } };
  });
  const [note, setNote] = useState('');
  const [editing, setEditing] = useState<{ member: Member; role: MemberRole } | null>(null);
  const [removing, setRemoving] = useState<Member | null>(null);
  const [focusAfter, setFocusAfter] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);

  if (data.result.state === 'loading') return <StateBlock kind="loading" title="Loading members…" />;
  if (data.result.state === 'error') return <ErrorBlock what="the members" error={data.result.error} onRetry={data.retry} />;
  const { members, invites } = data.result.data;
  const name = (m: Member) => m.name ?? m.email ?? 'This member';

  const fail = (what: string, r: { error: { status: number; code: string; reason: string } }) => {
    if (r.error.status === 401) expire();
    if (r.error.code === 'LAST_OWNER') return 'There must always be an owner. Make someone else an owner first.';
    return `${what}. ${errorSentence(r.error)}`;
  };

  const saveRole = async () => {
    if (!editing || busy) return;
    setBusy(true);
    setDialogError(null);
    const r = await changeRole(editing.member.userId, editing.role);
    setBusy(false);
    if (!r.ok) return setDialogError(fail("Couldn't change the role", r));
    setEditing(null);
    setNote(`${name(editing.member)} is now ${roleWord(editing.role).toLowerCase()}.`);
    if (editing.member.userId === me.userId) await refreshSession(); // your own role changed: the screens follow it
    data.refresh();
  };

  const remove = async () => {
    if (!removing || busy) return;
    setBusy(true);
    setDialogError(null);
    const r = await removeMember(removing.userId);
    setBusy(false);
    if (!r.ok) return setDialogError(fail("Couldn't remove them", r));
    setFocusAfter('members-title'); // their row, and its Remove button, are gone
    setRemoving(null);
    if (removing.userId === me.userId) {
      await refreshSession();
      return navigate('/');
    }
    setNote(`${name(removing)} was removed. Certificates they issued stay valid.`);
    data.refresh();
  };

  const invite = async (email: string, role: MemberRole) => {
    setInviteError(null);
    const r = await createInvite(email, role);
    if (r.ok) {
      setNote(`Invitation e-mailed to ${r.data.email} as ${roleWord(r.data.role).toLowerCase()}. The link works once and expires on ${formatDate(r.data.expiresAt)}.`);
      data.refresh();
      return null;
    }
    if (r.error.status === 401) expire();
    if (r.error.code === 'ALREADY_MEMBER') return `${email} is already a member.`;
    if (r.error.code === 'INVITE_EXISTS') return `An invitation to ${email} is already open. Cancel it below to send a new one.`;
    return `Couldn't send the invitation. ${errorSentence(r.error)}`;
  };

  const cancel = async (i: Invite) => {
    setInviteError(null);
    const r = await cancelInvite(i.id);
    if (!r.ok) return setInviteError(fail("Couldn't cancel the invitation", r));
    setNote(`The invitation to ${i.email} was cancelled; its link no longer works.`);
    data.refresh();
    requestAnimationFrame(() => document.getElementById('pending-title')?.focus()); // its row is gone
  };

  return (
    <div className="sett">
      <p role="status" className="sett__note">
        {note}
      </p>
      <section className="sett__section" aria-labelledby="members-title">
        <h2 id="members-title" className="sett__h2" tabIndex={-1}>
          Members
        </h2>
        <MemberTable
          members={members}
          meId={me.userId}
          onChangeRole={(m) => {
            setDialogError(null);
            setEditing({ member: m, role: m.role });
          }}
          onRemove={(m) => {
            setDialogError(null);
            setFocusAfter(null);
            setRemoving(m);
          }}
        />
      </section>
      <section className="sett__section" aria-labelledby="invite-title">
        <h2 id="invite-title" className="sett__h2">
          Invite someone
        </h2>
        <InviteForm onInvite={invite} />
      </section>
      <section className="sett__section" aria-labelledby="pending-title">
        <h2 id="pending-title" className="sett__h2" tabIndex={-1}>
          Waiting to be accepted
        </h2>
        {invites.length === 0 ? (
          <p className="sett__note">No open invitations. Each one appears here until it is accepted, cancelled or expires.</p>
        ) : (
          <div className="table-wrap">
            <table className="table table--stack">
              <thead>
                <tr>
                  <th scope="col">E-mail</th>
                  <th scope="col">Role</th>
                  <th scope="col">Link expires</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {invites.map((i) => (
                  <tr key={i.id}>
                    <td className="table__wrap" data-label="E-mail">
                      {i.email}
                    </td>
                    <td data-label="Role">{roleWord(i.role)}</td>
                    <td className="num" data-label="Expires">
                      {formatDate(i.expiresAt)}
                    </td>
                    <td>
                      <Button variant="quiet" aria-label={`Cancel the invitation to ${i.email}`} onClick={() => void cancel(i)}>
                        Cancel invitation
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <FormAlert message={inviteError} />
      </section>

      <ConfirmDialog
        open={!!editing}
        title={editing ? `Change the role of ${name(editing.member)}` : ''}
        confirm="Save role"
        busy={busy}
        error={dialogError}
        onConfirm={() => void saveRole()}
        onClose={() => setEditing(null)}
      >
        {editing && <RoleChoices name="member-role" legend="New role" value={editing.role} onChange={(role) => setEditing({ ...editing, role })} />}
        {editing?.member.userId === me.userId && <p className="sett__note">This is your own role. Without owner you can no longer open this page.</p>}
      </ConfirmDialog>
      <ConfirmDialog
        open={!!removing}
        title={removing ? `Remove ${name(removing)}?` : ''}
        confirm="Remove from the organisation"
        danger
        busy={busy}
        error={dialogError}
        onConfirm={() => void remove()}
        onClose={() => setRemoving(null)}
        focusOnClose={focusAfter}
      >
        <p>
          {removing?.userId === me.userId
            ? `You lose access to ${me.orgName} at once. To come back, another owner must invite you again.`
            : `They lose access to ${me.orgName} at once. To undo it, invite them again.`}{' '}
          Certificates already issued stay valid.
        </p>
      </ConfirmDialog>
    </div>
  );
}

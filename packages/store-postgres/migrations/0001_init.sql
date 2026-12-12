-- Control and memory: who may write where, and the memory documents, which are the source of truth.
create table scopes (
  id text primary key check (id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table credentials (
  id text primary key,
  principal text not null,
  secret_sha256 text not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create table grants (
  id bigint generated always as identity primary key,
  credential_id text not null references credentials (id),
  scope_id text not null references scopes (id),
  role text not null check (role in ('read', 'write')),
  created_at timestamptz not null default now(),
  constraint grants_credential_id_scope_id_role_key unique (credential_id, scope_id, role)
);

create table memory_documents (
  id bigint generated always as identity primary key,
  scope_id text not null references scopes (id),
  document_key text not null,
  content text not null,
  context text not null,
  tags jsonb not null,
  occurred_at timestamptz not null,
  session_key text,
  metadata jsonb not null,
  ci_key text generated always as (metadata->>'ci_key') stored,
  created_at timestamptz not null default now(),
  accepted_at timestamptz not null,
  -- Raised by the database whenever what the document says changes, whoever writes it: two versions accepted at the
  -- same instant stay apart.
  revision bigint not null default 1,
  constraint memory_documents_scope_id_document_key_key unique (scope_id, document_key)
);

create table audit_events (
  id bigint generated always as identity primary key,
  actor text not null,
  action text not null,
  subject text not null,
  detail jsonb not null,
  created_at timestamptz not null default now()
);

create function memory_documents_revision() returns trigger language plpgsql as $$
begin
  new.revision := old.revision;
  if (new.content, new.context, new.tags, new.occurred_at, new.session_key, new.metadata)
     is distinct from (old.content, old.context, old.tags, old.occurred_at, old.session_key, old.metadata) then
    new.revision := old.revision + 1;
  end if;
  return new;
end $$;

create trigger memory_documents_revision before update on memory_documents
  for each row execute function memory_documents_revision();

create index memory_documents_scope_id_ci_key_idx on memory_documents (scope_id, ci_key);

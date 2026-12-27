import { ResourceRefreshNotice } from "@/components/resource-refresh-notice";
import { useState, type ComponentType } from "react";
import { Settings2 } from "lucide-react";
import type {
  OAuthProviderConfig,
  ProxyGroupConfig,
} from "../../../../src/config/types";
import { useNativeResources, type NativeResources } from "@/lib/resources";
import { ErrorNotice, Loading, PageHeading, Status } from "@/components/common";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { moveAccount } from "./account-order";
import { useNativeProviderMutation } from "@/features/providers/api";

type EditorAction =
  | { kind: "settings" }
  | { kind: "account"; credentialId?: string }
  | { kind: "remove"; credentialId: string };
type NativeType = OAuthProviderConfig["type"];
type Provider<T extends NativeType> = Extract<OAuthProviderConfig, { type: T }>;
type Editor<T extends NativeType> = {
  snapshot: NativeResources<T>;
} & EditorAction;
interface AccountsProps<T extends NativeType> {
  provider: Provider<T>;
  version: number;
  pending: boolean;
  onAdd: () => void;
  onConfigure: (id: string) => void;
  onRemove: (id: string) => void;
  onMove: (id: string, direction: -1 | 1) => void;
  onToggle: (id: string, disabled: boolean) => void;
}
interface SettingsProps<T extends NativeType> {
  provider: Provider<T>;
  groups: ProxyGroupConfig[];
  pending: boolean;
  onSave: (provider: Provider<T>) => Promise<void>;
  close: () => void;
}
interface AccountProps<T extends NativeType> extends SettingsProps<T> {
  credentialId?: string;
  version: number;
  configurationVersion: number;
}
interface NativeProviderPageProps<T extends NativeType> {
  type: T;
  title: string;
  description: string;
  accountLabel: string;
  accounts: ComponentType<AccountsProps<T>>;
  settings: ComponentType<SettingsProps<T>>;
  accountForm: ComponentType<AccountProps<T>>;
}

/** Shared resource lifecycle; each provider composes its own account and settings UI. */
export function NativeProviderPage<T extends NativeType>({
  type,
  title,
  description,
  accountLabel,
  accounts: Accounts,
  settings: SettingsForm,
  accountForm: AccountForm,
}: NativeProviderPageProps<T>) {
  const configuration = useNativeResources(type);
  const save = useNativeProviderMutation(type);
  const [editor, setEditor] = useState<Editor<T> | null>(null);
  if (configuration.isPending) return <Loading />;
  if (configuration.error)
    return (
      <ErrorNotice
        error={configuration.error}
        retry={() => void configuration.refetch()}
      />
    );
  const provider = configuration.data.provider;
  const editingProvider = editor?.snapshot.provider ?? provider;
  const open = (action: EditorAction) => {
    save.reset();
    setEditor({ ...action, snapshot: structuredClone(configuration.data) });
  };
  const persistOrder = async (
    snapshot: NativeResources<T>,
    next: Provider<T>,
  ) => {
    await save.mutateAsync({
      action: "reorder-credentials",
      providerId: next.id,
      ids: next.credentials.map((credential) => credential.id),
      version: snapshot.version,
    });
  };
  const saveEditor = async (next: Provider<T>) => {
    if (!editor) return;
    const version = editor.snapshot.version;
    if (editor.kind === "settings") {
      const configuredModels = new Set(next.models);
      await save.mutateAsync({
        action: "settings",
        provider: next,
        version,
        removesModels: editor.snapshot.provider.models.some(
          (model) => !configuredModels.has(model),
        ),
      });
    } else if (editor.kind === "remove")
      await save.mutateAsync({
        action: "delete-credential",
        providerId: next.id,
        credentialId: editor.credentialId,
        version,
      });
    else {
      const credential = editor.credentialId
        ? next.credentials.find((item) => item.id === editor.credentialId)
        : next.credentials.find(
            (item) =>
              !editingProvider.credentials.some((old) => old.id === item.id),
          );
      if (!credential) throw new Error("Credential is missing from the editor");
      await save.mutateAsync({
        action: editor.credentialId ? "update-credential" : "create-credential",
        providerId: next.id,
        credential,
        version,
      });
    }
    setEditor(null);
  };
  const close = () => {
    if (!save.isPending) setEditor(null);
  };
  const failedSave = save.variables;
  let dialogTitle = `Add ${accountLabel} account`;
  if (editor?.kind === "settings") dialogTitle = `${title} settings`;
  else if (editor?.kind === "account" && editor.credentialId)
    dialogTitle = `Manage ${accountLabel} account`;
  return (
    <>
      <ResourceRefreshNotice resource={configuration} />
      <PageHeading
        title={title}
        description={description}
        badge={<Status value={provider.disabled ? "disabled" : "enabled"} />}
      >
        <Button
          variant="outline"
          disabled={save.isPending}
          onClick={() => open({ kind: "settings" })}
        >
          <Settings2 />
          Settings
        </Button>
      </PageHeading>
      {!editor && save.error && (
        <ErrorNotice
          error={save.error}
          retry={failedSave ? () => save.mutate(failedSave) : undefined}
        />
      )}
      <Accounts
        provider={provider}
        version={configuration.data.version}
        pending={save.isPending}
        onAdd={() => open({ kind: "account" })}
        onConfigure={(credentialId) => open({ kind: "account", credentialId })}
        onRemove={(credentialId) => open({ kind: "remove", credentialId })}
        onMove={(id, direction) => {
          void persistOrder(
            configuration.data,
            moveAccount(provider, id, direction),
          ).catch(() => {});
        }}
        onToggle={(id, disabled) => {
          const credential = provider.credentials.find(
            (item) => item.id === id,
          );
          if (!credential) return;
          save.mutate({
            action: "update-credential",
            providerId: provider.id,
            credential: { ...credential, disabled },
            version: configuration.data.version,
          });
        }}
      />
      <Dialog
        open={!!editor && editor.kind !== "remove"}
        onOpenChange={(value) => {
          if (!value) close();
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{dialogTitle}</DialogTitle>
            <DialogDescription>
              Saved changes apply to new requests immediately.
            </DialogDescription>
          </DialogHeader>
          {editor?.kind === "settings" && (
            <SettingsForm
              provider={editingProvider}
              groups={editor.snapshot.groups}
              pending={save.isPending}
              onSave={saveEditor}
              close={close}
            />
          )}
          {editor?.kind === "account" && (
            <AccountForm
              provider={editingProvider}
              credentialId={editor.credentialId}
              groups={editor.snapshot.groups}
              version={editor.snapshot.version}
              configurationVersion={configuration.data.version}
              pending={save.isPending}
              onSave={saveEditor}
              close={close}
            />
          )}
          {editor && editor.snapshot.version !== configuration.data.version && (
            <p role="alert" className="text-sm text-destructive">
              The configuration changed. Your edits are retained; reopen from
              the latest configuration before saving.
            </p>
          )}
          {save.error && <ErrorNotice error={save.error} />}
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={editor?.kind === "remove"}
        onOpenChange={(value) => {
          if (!value) close();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove this {accountLabel} account?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This removes its saved reference. {accountLabel} authorization is
              kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {save.error && <ErrorNotice error={save.error} />}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={save.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={save.isPending}
              onClick={(event) => {
                event.preventDefault();
                if (editor?.kind !== "remove") return;
                void saveEditor({
                  ...editingProvider,
                  disabled:
                    editingProvider.disabled ||
                    editingProvider.credentials.length === 1,
                  credentials: editingProvider.credentials.filter(
                    (credential) => credential.id !== editor.credentialId,
                  ),
                }).catch(() => {});
              }}
            >
              Remove account
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

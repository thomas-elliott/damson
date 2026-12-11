import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ChevronLeft, Plus, Trash2 } from "lucide-react";

import { isNotFound } from "@/api";
import { AssetPicker } from "@/components/AssetPicker";
import { AuditList } from "@/components/AuditList";
import { Shell } from "@/components/Shell";
import {
  Badge,
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbSeparator,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  ErrorState,
  FieldRow,
  formatBytes,
  IconButton,
  LicenceBar,
  LicencePill,
  LoadingState,
  PageContent,
  ProjectGlyph,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Toolbar,
  ToolbarSpacer,
  useConfirm,
} from "@/design-system";
import {
  useAssetDetail,
  useProject,
  useProjectAudit,
  type AssetRow,
  type LicenceStatus,
  type ProjectPinDetail,
} from "@/hooks/useDataQueries";
import {
  useDeleteProject,
  usePinAssetToProject,
  useUnpinAssetFromProject,
} from "@/hooks/useMutations";
import { targetDistributionLabel } from "@/lib/targetDistribution";

export function ProjectDetailPage() {
  const { id } = useParams();
  const projectId = id ? Number(id) : null;
  const { data: project, loading, error, failed, reload } = useProject(projectId);
  const navigate = useNavigate();
  const del = useDeleteProject();
  const [pinDialogOpen, setPinDialogOpen] = useState(false);
  const { confirm, dialog: confirmDialog } = useConfirm();

  if (!projectId) return null;

  const counts = summariseLicenceCounts(project?.pins ?? []);

  return (
    <Shell
      main={
        <>
          <Toolbar>
            {/* The crumb beside it already says Projects; the back button is the
                chevron alone. */}
            <IconButton
              aria-label="Back to projects"
              size="sm"
              onClick={() => navigate("/projects")}
            >
              <ChevronLeft />
            </IconButton>
            <Breadcrumb>
              <BreadcrumbItem>Projects</BreadcrumbItem>
              <BreadcrumbSeparator />
              <BreadcrumbItem current>{project?.name ?? "—"}</BreadcrumbItem>
            </Breadcrumb>
            <ToolbarSpacer />
            {/* Nothing to act on until the project loads, or if it fails to. */}
            <Button
              variant="primary"
              leadingIcon={<Plus size={12} />}
              disabled={!project}
              onClick={() => setPinDialogOpen(true)}
            >
              Pin asset
            </Button>
            <Button
              variant="destructive"
              leadingIcon={<Trash2 size={12} />}
              disabled={!project}
              onClick={async () => {
                if (!project) return;
                const ok = await confirm({
                  title: `Delete project "${project.name}"?`,
                  description: "Pinned assets stay in your library — only the project is removed.",
                  confirmLabel: "Delete project",
                  tone: "destructive",
                });
                if (ok) {
                  del.mutate(project.id, {
                    onSuccess: () => navigate("/projects"),
                  });
                }
              }}
            >
              Delete
            </Button>
          </Toolbar>

          {loading ? (
            <LoadingState />
          ) : failed && !isNotFound(error) ? (
            <ErrorState title="Couldn't load this project" onRetry={reload} />
          ) : !project ? (
            <EmptyState title="Project not found" description="It may have been deleted." />
          ) : (
            <PageContent className="gap-5">
              <header className="flex items-start gap-4">
                <ProjectGlyph
                  size="lg"
                  glyph={project.glyph || project.name[0]}
                  color={project.glyph_color || "oklch(0.4 0.14 260)"}
                />
                <div className="flex-1">
                  <h1 className="text-heading-semibold text-foreground">{project.name}</h1>
                  <div className="mt-1 flex items-center gap-2 text-caption">
                    <Badge size="sm">{targetDistributionLabel(project.target_distribution)}</Badge>
                    <span>· {project.asset_count} assets pinned</span>
                    {project.updates_available > 0 && (
                      <span className="text-warning">
                        · {project.updates_available} updates available
                      </span>
                    )}
                  </div>
                  {project.description && (
                    <p className="mt-2 max-w-prose text-ui text-muted-foreground">
                      {project.description}
                    </p>
                  )}
                </div>
              </header>

              {/* A meter with nothing to meter says "empty" twice; the pinned
                  assets' empty state below already does. */}
              {project.asset_count > 0 && (
                <section className="rounded-md border border-border bg-card p-3">
                  <div className="mb-2 text-overline text-subtle-foreground">Licence mix</div>
                  <LicenceBar counts={counts} size="md" />
                  <div className="mt-1 flex gap-3 text-label text-subtle-foreground">
                    <span>
                      <span className="font-mono text-success">{counts.ok}</span> compliant
                    </span>
                    <span>
                      <span className="font-mono text-warning">{counts.warn}</span> review
                    </span>
                    <span>
                      <span className="font-mono text-destructive">{counts.err}</span> violation
                    </span>
                    <span>
                      <span className="font-mono text-unknown">{counts.unk}</span> unknown
                    </span>
                  </div>
                </section>
              )}

              <section>
                <h2 className="mb-2 text-ui font-medium text-foreground">Pinned assets</h2>
                {project.pins.length === 0 ? (
                  <EmptyState
                    title="No assets pinned"
                    description="Pin assets from your library to track their versions for this project."
                    action={
                      <Button
                        variant="primary"
                        leadingIcon={<Plus size={12} />}
                        onClick={() => setPinDialogOpen(true)}
                      >
                        Pin asset
                      </Button>
                    }
                  />
                ) : (
                  <table className="w-full border-collapse text-table-row">
                    <thead>
                      <tr className="border-b border-border text-left text-table-header text-subtle-foreground">
                        <th className="py-2 font-normal">Asset</th>
                        <th className="py-2 font-normal">Pinned</th>
                        <th className="py-2 font-normal">Latest</th>
                        <th className="py-2 font-normal">Licence</th>
                        <th className="py-2 text-right font-normal">Size</th>
                        <th className="py-2 font-normal">Status</th>
                        <th className="py-2" />
                      </tr>
                    </thead>
                    <tbody>
                      {project.pins.map((p) => (
                        <ProjectPinRow
                          key={p.pin_id}
                          projectId={project.id}
                          pin={p}
                          confirm={confirm}
                        />
                      ))}
                    </tbody>
                  </table>
                )}
              </section>

              <section>
                <h2 className="mb-2 text-ui font-medium text-foreground">Recent activity</h2>
                <ProjectAuditPanel projectId={project.id} />
              </section>
            </PageContent>
          )}

          <PinAssetDialog
            open={pinDialogOpen}
            onOpenChange={setPinDialogOpen}
            projectId={projectId}
            pins={project?.pins ?? []}
          />
          {confirmDialog}
        </>
      }
    />
  );
}

function ProjectPinRow({
  projectId,
  pin,
  confirm,
}: {
  projectId: number;
  pin: ProjectPinDetail;
  confirm: ReturnType<typeof useConfirm>["confirm"];
}) {
  const unpin = useUnpinAssetFromProject();
  const repin = usePinAssetToProject();
  return (
    <tr className="border-b border-border/60 hover:bg-muted">
      <td className="py-2 text-foreground">
        <Link to={`/library/${pin.asset_id}`} className="hover:underline">
          {pin.asset_name}
        </Link>
      </td>
      <td className="py-2 font-mono text-muted-foreground">
        {pin.is_reference ? (
          "Reference"
        ) : pin.pinned_version_id ? (
          <Link
            className="hover:underline"
            to={`/library/${pin.asset_id}/package?version=${pin.pinned_version_id}`}
          >
            {pin.version_label || "Unversioned"}
          </Link>
        ) : (
          pin.version_label
        )}
      </td>
      <td
        className={"py-2 font-mono " + (pin.has_update ? "text-warning" : "text-subtle-foreground")}
      >
        {pin.latest_label ?? "—"} {pin.has_update ? "↑" : ""}
      </td>
      <td className="py-2">
        {pin.licence_spdx ? (
          <LicencePill status={pin.licence_status as LicenceStatus} spdx={pin.licence_spdx} />
        ) : (
          <span className="text-label text-faint-foreground">—</span>
        )}
      </td>
      <td className="py-2 text-right font-mono text-muted-foreground">
        {pin.is_reference ? "—" : formatBytes(pin.size_bytes)}
      </td>
      <td className="py-2 text-label">
        {pin.has_update ? (
          <button
            type="button"
            onClick={() =>
              pin.latest_version_id &&
              repin.mutate({
                projectId,
                asset_id: pin.asset_id,
                version_id: pin.latest_version_id,
              })
            }
            className="text-warning hover:underline"
          >
            Upgrade to {pin.latest_label}
          </button>
        ) : (
          <span className="text-faint-foreground">Up to date</span>
        )}
      </td>
      <td className="py-2 text-right">
        <Button
          size="sm"
          variant="ghost"
          onClick={async () => {
            const ok = await confirm({
              title: `Unpin "${pin.asset_name}"?`,
              description: "The asset stays in your library — only this project's pin is removed.",
              confirmLabel: "Unpin",
              tone: "destructive",
            });
            if (ok) unpin.mutate({ projectId, pinId: pin.pin_id });
          }}
        >
          Unpin
        </Button>
      </td>
    </tr>
  );
}

function ProjectAuditPanel({ projectId }: { projectId: number }) {
  const { data: entries, loading, failed, reload } = useProjectAudit(projectId);
  if (loading) {
    return <LoadingState variant="inline" />;
  }
  if (failed) {
    return <ErrorState title="Couldn't load recent activity" onRetry={reload} />;
  }
  return (
    <AuditList
      entries={entries.slice(0, 25)}
      emptyTitle="No activity yet"
      emptyDescription="Pinning, upgrading, and project edits will show up here."
    />
  );
}

function summariseLicenceCounts(pins: { licence_status: LicenceStatus }[]) {
  const counts = { ok: 0, warn: 0, err: 0, unk: 0 };
  for (const p of pins) {
    const s = p.licence_status ?? "unk";
    counts[s] = (counts[s] ?? 0) + 1;
  }
  return counts;
}

function pinnedNote(p: ProjectPinDetail) {
  return p.is_reference ? "Pinned" : `Pinned · ${p.version_label || "unversioned"}`;
}

function pinnedSentence(p: ProjectPinDetail) {
  return p.is_reference
    ? " is already pinned"
    : ` is pinned at ${p.version_label || "unversioned"}`;
}

function pinButtonLabel(versioned: boolean, pinned: boolean) {
  if (pinned) return versioned ? "Change pinned version" : "Already pinned";
  return versioned ? "Pin version" : "Pin asset";
}

function PinAssetDialog({
  open,
  onOpenChange,
  projectId,
  pins,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  projectId: number;
  pins: ProjectPinDetail[];
}) {
  const pin = usePinAssetToProject();
  const [picked, setPicked] = useState<AssetRow | null>(null);
  // A version the user chose; null means the one it is pinned at, or else the
  // picked asset's current one.
  const [versionId, setVersionId] = useState<string | null>(null);
  const versioned = picked != null && !picked.is_reference;
  const existing = picked ? pins.find((p) => p.asset_id === picked.id) : undefined;
  const {
    data: detail,
    failed: detailFailed,
    reload: reloadDetail,
  } = useAssetDetail(versioned ? picked.id : null);
  const versions = detail?.versions ?? [];
  const defaultVersion = existing?.pinned_version_id ?? detail?.current_version_id;
  const chosenVersion = versionId ?? (defaultVersion != null ? String(defaultVersion) : "");
  // Re-pinning an asset at the version it already has changes nothing.
  const unchanged =
    existing != null && (!versioned || chosenVersion === String(existing.pinned_version_id));

  const reset = () => {
    setPicked(null);
    setVersionId(null);
    pin.reset();
  };

  const close = (next: boolean) => {
    if (!next) reset();
    onOpenChange(next);
  };

  const submit = () => {
    if (!picked) return;
    pin.mutate(
      {
        projectId,
        asset_id: picked.id,
        version_id: versioned ? Number(chosenVersion) : undefined,
      },
      { onSuccess: () => close(false) },
    );
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Pin an asset</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <AssetPicker
            aria-label="Asset"
            placeholder="Search assets to pin"
            notes={new Map(pins.map((p) => [p.asset_id, pinnedNote(p)]))}
            selectedId={picked?.id ?? null}
            onSelect={(a) => {
              setPicked(a);
              setVersionId(null);
              pin.reset();
            }}
          />
          {picked && (
            <p className="text-label text-muted-foreground">
              {existing ? "" : "Pinning "}
              <span className="text-foreground">{picked.name}</span>
              {existing && pinnedSentence(existing)}
            </p>
          )}
          {versioned && detailFailed && (
            <ErrorState title="Couldn't load this asset's versions" onRetry={reloadDetail} />
          )}
          {versioned && detail && versions.length === 0 && (
            <p className="text-label text-subtle-foreground">This asset has no versions to pin</p>
          )}
          {versioned && versions.length > 0 && (
            <FieldRow label="Version">
              <Select value={chosenVersion} onValueChange={setVersionId}>
                <SelectTrigger aria-label="Version">
                  <SelectValue placeholder="Pick a version" />
                </SelectTrigger>
                <SelectContent>
                  {versions.map((v) => (
                    <SelectItem key={v.id} value={String(v.id)}>
                      {v.version_label || v.store_version || "unversioned"}
                      {v.is_current ? " (current)" : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FieldRow>
          )}
          {pin.error && <p className="text-label text-destructive">{pin.error.message}</p>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={submit}
            disabled={!picked || (versioned && !chosenVersion) || unchanged || pin.isPending}
          >
            {pinButtonLabel(versioned, existing != null)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

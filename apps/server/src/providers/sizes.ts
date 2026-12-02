import { vmSizes, type ProviderField, type ProviderId, type VmSize } from "@vmbridge/contracts";

/** A machine as providers that take any size are asked for it. */
export interface Machine {
  cpu: number;
  memoryMb: number;
  /** Only where the provider sets disk per sandbox. */
  diskGb?: number;
}

/** "16 vCPU, 32 GB", and on providers with sized disks optionally ", 200 GB disk". Decimals are allowed. */
const pattern = /^(\d+(?:\.\d+)?) ?vcpus?, ?(\d+(?:\.\d+)?) ?gb(?:, ?(\d+) ?gb disk)?$/i;

export function parseMachine(text: string): Machine | null {
  const match = pattern.exec(text.trim().replace(/\s+/g, " "));
  if (!match) return null;
  const cpu = Number(match[1]);
  const memoryMb = Math.round(Number(match[2]) * 1024);
  if (!(cpu > 0) || !(memoryMb > 0)) return null;
  return match[3] ? { cpu, memoryMb, diskGb: Number(match[3]) } : { cpu, memoryMb };
}

export const formatMachine = ({ cpu, memoryMb, diskGb }: Machine) =>
  `${cpu} vCPU, ${Number((memoryMb / 1024).toFixed(2))} GB${diskGb ? `, ${diskGb} GB disk` : ""}`;

/** The provider option that holds a size's machine. */
export const sizeField = (size: VmSize) => `${size}Size`;

const sizeNames: Record<VmSize, string> = { small: "Small", medium: "Medium", large: "Large" };

/**
 * One optional text field per size for providers that create any machine (`ProviderDefinition.customSizes`). Empty
 * keeps the provider's default for that size.
 */
export function sizeFields(defaults: Record<VmSize, string>, disk: boolean): ProviderField[] {
  return vmSizes.map((size) => ({
    key: sizeField(size),
    label: `${sizeNames[size]} size`,
    kind: "text" as const,
    required: false,
    placeholder: defaults[size],
    help:
      size === "large"
        ? `vCPU and GB of memory${disk ? ", optionally GB of disk" : ""}, such as "16 vCPU, 32 GB${disk ? ", 100 GB disk" : ""}". Up to what your plan allows. Empty uses the placeholder.`
        : undefined,
  }));
}

/** Why a size field's value cannot be saved, or null when it can (or the field is not a size field). */
export function checkSizeField(key: string, value: string, disk: boolean): string | null {
  const size = vmSizes.find((entry) => sizeField(entry) === key);
  if (!size) return null;
  const machine = parseMachine(value);
  if (!machine) return `${sizeNames[size]} size must read like "16 vCPU, 32 GB"${disk ? ' or "16 vCPU, 32 GB, 100 GB disk"' : ""}.`;
  if (machine.diskGb && !disk) return `${sizeNames[size]} size cannot set disk on this provider.`;
  return null;
}

/** Each size's machine: the saved option where it reads, otherwise the provider's default label. */
export function machines(defaults: Record<VmSize, string>, values: Record<string, string | undefined>): Record<VmSize, Machine> {
  return Object.fromEntries(
    vmSizes.map((size) => {
      const machine = parseMachine(values[sizeField(size)] ?? "") ?? parseMachine(defaults[size]);
      if (!machine) throw new Error(`Unreadable default size label "${defaults[size]}".`);
      return [size, machine];
    }),
  ) as Record<VmSize, Machine>;
}

/** The labels shown for each size, with saved sizes in place of the defaults. */
export function sizeLabels(defaults: Record<VmSize, string>, values: Record<string, string | undefined>): Record<VmSize, string> {
  return Object.fromEntries(
    vmSizes.map((size) => {
      const machine = parseMachine(values[sizeField(size)] ?? "");
      return [size, machine ? formatMachine(machine) : defaults[size]];
    }),
  ) as Record<VmSize, string>;
}

/**
 * Where size labels read each provider's saved options. Fleet sets it on start; labels are read in many places
 * (pricing, placement, the dashboard) that have no settings of their own.
 */
let readOptions: (provider: ProviderId) => Record<string, string | undefined> = () => ({});

export function useSizeOptions(read: typeof readOptions) {
  readOptions = read;
}

/** The saved options, or none when they cannot be read (a closed database), so labels fall back to the defaults. */
export function savedSizeOptions(provider: ProviderId): Record<string, string | undefined> {
  try {
    return readOptions(provider);
  } catch {
    return {};
  }
}

import { forwardRef, type ComponentPropsWithoutRef } from "react";
import * as RadixCheckbox from "@radix-ui/react-checkbox";
import { Check } from "lucide-react";

import { cn } from "@/design-system/utils";

export interface CheckboxProps extends ComponentPropsWithoutRef<typeof RadixCheckbox.Root> {
  /** Accessible label; required when a visible label isn't provided elsewhere. */
  "aria-label"?: string;
  /** `lg` is a 24px target for a checkbox that floats over artwork. */
  size?: "md" | "lg";
}

export const Checkbox = forwardRef<React.ElementRef<typeof RadixCheckbox.Root>, CheckboxProps>(
  function Checkbox({ className, size = "md", ...props }, ref) {
    return (
      <RadixCheckbox.Root
        ref={ref}
        className={cn(
          "grid shrink-0 place-items-center rounded-sm border border-border-strong bg-control text-primary-foreground transition-colors duration-fast ease-standard",
          size === "lg" ? "size-6" : "size-[15px]",
          "hover:border-faint-foreground",
          "data-[state=checked]:border-transparent data-[state=checked]:bg-primary",
          "data-[state=indeterminate]:border-transparent data-[state=indeterminate]:bg-primary",
          "disabled:cursor-not-allowed disabled:opacity-50",
          className,
        )}
        {...props}
      >
        <RadixCheckbox.Indicator className="grid place-items-center">
          <Check size={size === "lg" ? 16 : 10} strokeWidth={3} />
        </RadixCheckbox.Indicator>
      </RadixCheckbox.Root>
    );
  },
);

import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { useDoubleClickAsset } from "./useDoubleClickAsset";

const open = vi.fn();

function Cards() {
  const [selected, setSelected] = useState<number>();
  const doubleClickProps = useDoubleClickAsset(open);
  return (
    <div {...doubleClickProps}>
      {[1, 2].map((id) => (
        <button key={id} data-asset-id={id} onClick={() => setSelected(id)}>
          card {id}
        </button>
      ))}
      {selected && <aside>panel {selected}</aside>}
    </div>
  );
}

function setup() {
  open.mockClear();
  render(<Cards />);
}

const card = (id: number) => screen.getByRole("button", { name: `card ${id}` });
const press = (el: Element, clientX = 10) => fireEvent.pointerDown(el, { clientX, button: 0 });
const click = (el: Element, clientX = 10) => {
  press(el, clientX);
  fireEvent.click(el, { clientX, detail: 1 });
};

describe("useDoubleClickAsset", () => {
  it("opens the asset the first click hit when a panel covers it for the second", () => {
    setup();
    click(card(1));
    click(screen.getByText("panel 1"));
    expect(open).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("keeps the second click from selecting the card that moved into place", () => {
    setup();
    click(card(1));
    click(card(2));
    expect(open).toHaveBeenCalledExactlyOnceWith(1);
    expect(screen.getByText("panel 1")).toBeInTheDocument();
  });

  it("needs only the second press, since its click is lost when the card is replaced", () => {
    setup();
    click(card(1));
    press(card(1));
    expect(open).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("treats quick clicks on two different cards as two selections", () => {
    setup();
    click(card(1), 10);
    click(card(2), 300);
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByText("panel 2")).toBeInTheDocument();
  });

  it("ignores repeated keyboard activation", () => {
    setup();
    fireEvent.click(card(1), { detail: 0 });
    fireEvent.click(card(1), { detail: 0 });
    expect(open).not.toHaveBeenCalled();
  });
});

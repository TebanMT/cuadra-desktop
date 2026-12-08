import { fireEvent } from "@testing-library/react";
import { useAuthStore } from "@/stores/useAuthStore";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { renderWithProviders } from "@/test/utils";
import { todayIso } from "@/lib/dates";
import { MemberForm } from "../MemberForm";

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    api: {
      // Path-aware: la búsqueda de duplicados por nombre (MemberMatches,
      // debounce 300ms) también pega api.get — si le devolvemos el array
      // de planes renderiza Links sin Router y el test truena según el
      // timing. Miembros → lista vacía; todo lo demás → los planes.
      get: vi.fn(async (path: string) => {
        if (path.endsWith("/charge-settings")) return {};
        // OJO: "/membership-types" también contiene "/members" — el match
        // debe ser del endpoint exacto (con ? o fin de string).
        if (typeof path === "string" && /\/members(\?|$)/.test(path)) {
          return { items: [], total: 0, page: 1, page_size: 20 };
        }
        return [
          {
            id: "p1",
            name: "Mensual",
            price: 500,
            duration_days: 30,
            enrollment_fee: 0,
            maintenance_fee: 0,
            active: true,
          },
        ];
      }),
      post: vi.fn(),
      patch: vi.fn(),
      put: vi.fn(),
      delete: vi.fn(),
    },
  };
});

describe("MemberForm", () => {
  beforeEach(() => { vi.clearAllMocks(); useAuthStore.setState({ readOnly: false }); });

  function renderCreateForm(onSubmit: ReturnType<typeof vi.fn>) {
    return renderWithProviders(
      <MemoryRouter>
        <MemberForm
          mode="create"
          submitting={false}
          onSubmit={onSubmit}
          onCancel={() => {}}
        />
      </MemoryRouter>,
    );
  }

  it("flags missing name on submit", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    renderCreateForm(onSubmit);

    await user.click(screen.getByRole("button", { name: /inscribir y cobrar/i }));

    expect(await screen.findByText(/el nombre debe tener entre 3 y 100/i)).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("flags invalid phone (less than 10 digits)", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    renderCreateForm(onSubmit);

    await user.type(screen.getByLabelText(/nombre completo/i), "Juan Pérez");
    // /^teléfono/ y no /teléfono/: el label del check "Sin teléfono"
    // también contiene la palabra y el matcher laxo daría ambigüedad.
    await user.type(screen.getByLabelText(/^teléfono/i), "12345");
    await user.click(screen.getByRole("button", { name: /inscribir y cobrar/i }));

    expect(await screen.findByText(/teléfono de 10 dígitos/i)).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("permite alta sin teléfono SOLO con el check explícito", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    renderCreateForm(onSubmit);

    await user.type(screen.getByLabelText(/nombre completo/i), "Juan Pérez");

    // Sin el check, teléfono vacío rebota.
    await user.click(screen.getByRole("button", { name: /inscribir y cobrar/i }));
    expect(await screen.findByText(/teléfono de 10 dígitos/i)).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();

    // Con el check: el input se deshabilita y el submit sale con
    // no_phone=true + phone="".
    await user.click(screen.getByLabelText(/sin teléfono/i));
    expect(screen.getByLabelText(/^teléfono/i)).toBeDisabled();
    expect(screen.getByText(/no recibirá avisos por whatsapp/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /inscribir y cobrar/i }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const payload = onSubmit.mock.calls[0][0];
    expect(payload.values.no_phone).toBe(true);
    expect(payload.values.phone).toBe("");
  });

  it("el check limpia un número ya tecleado", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    renderCreateForm(onSubmit);

    await user.type(screen.getByLabelText(/nombre completo/i), "Juan Pérez");
    await user.type(screen.getByLabelText(/^teléfono/i), "4421234567");
    await user.click(screen.getByLabelText(/sin teléfono/i));

    await user.click(screen.getByRole("button", { name: /inscribir y cobrar/i }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0].values.phone).toBe("");
  });
  it("recalcula el inicio del plan al montar, no al cargar el módulo (app abierta varios días)", async () => {
    // La recepción deja la app abierta días: el módulo se cargó "ayer" (el
    // import de este archivo) y el alta ocurre "mañana" (Date fakeado). El
    // default de start_date debe ser el día del alta, no el del load.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 24 * 3600 * 1000));
    try {
      const user = userEvent.setup();
      const onSubmit = vi.fn();
      renderCreateForm(onSubmit);

      await user.type(screen.getByLabelText(/nombre completo/i), "Juan Pérez");
      await user.click(screen.getByLabelText(/sin teléfono/i));
      await user.click(screen.getByRole("button", { name: /inscribir y cobrar/i }));

      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit.mock.calls[0][0].values.start_date).toBe(todayIso());
    } finally {
      vi.useRealTimers();
    }
  });

  it("declares the charge and blocks both click and form submit in read-only", async () => {
    useAuthStore.setState({ readOnly: true });
    const onSubmit = vi.fn();
    renderCreateForm(onSubmit);
    const submit = screen.getByRole("button", { name: /inscribir y cobrar/i });
    expect(submit).toBeDisabled();
    fireEvent.submit(submit.closest("form")!);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText(/la recepción está en solo lectura/)).toBeInTheDocument();
  });

});

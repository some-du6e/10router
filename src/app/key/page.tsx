import KeyHolderPage from "./KeyHolderPage";

export const metadata = { title: "Check your key | 10router" };

// Public: the key itself is the credential, checked through GET /v1/key.
export default function Page() {
  return <KeyHolderPage />;
}

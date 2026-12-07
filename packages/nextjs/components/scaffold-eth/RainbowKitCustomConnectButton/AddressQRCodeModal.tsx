import { QRCodeSVG } from "qrcode.react";
import { Address as AddressType } from "viem";
import { Address } from "~~/components/scaffold-eth";

type AddressQRCodeModalProps = {
  address: AddressType;
  modalId: string;
};

/** The QR code and the address under it; shared by the desktop modal and the phone sheet. */
export const AddressQRCode = ({ address }: { address: AddressType }) => (
  <div className="flex flex-col items-center gap-6">
    {/* Scales down on narrow phones so the quiet zone is never clipped; 256px wherever it fits.
        White tile + padding keep it scannable in dark mode. */}
    <div className="w-full max-w-64 rounded-2xl bg-white p-3 lg:rounded-none lg:bg-transparent lg:p-0">
      <QRCodeSVG value={address} size={256} className="block h-auto w-full" />
    </div>
    <div className="max-w-full text-center [overflow-wrap:anywhere]">
      <Address address={address} format="long" disableAddressLink onlyEnsOrAddress />
    </div>
  </div>
);

export const AddressQRCodeModal = ({ address, modalId }: AddressQRCodeModalProps) => {
  return (
    <>
      <div>
        <input type="checkbox" id={`${modalId}`} className="modal-toggle" />
        <label htmlFor={`${modalId}`} className="modal cursor-pointer">
          <label className="modal-box relative">
            {/* dummy input to capture event onclick on modal box */}
            <input className="h-0 w-0 absolute top-0 left-0" />
            <label htmlFor={`${modalId}`} className="btn btn-ghost btn-sm btn-circle absolute right-3 top-3">
              ✕
            </label>
            <div className="space-y-3 py-6">
              <AddressQRCode address={address} />
            </div>
          </label>
        </label>
      </div>
    </>
  );
};

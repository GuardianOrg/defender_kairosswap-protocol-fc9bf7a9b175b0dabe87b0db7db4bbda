"use client";

import React from "react";
import MintDevTokenContent from "./MintDevTokenContent";
import Modal from "./Modal";

interface MintDevTokenProps {
  isOpen: boolean;
  onClose: () => void;
}

const MintDevToken: React.FC<MintDevTokenProps> = ({ isOpen, onClose }) => {
  return (
    <Modal isOpen={isOpen} onClose={onClose} size="md">
      <MintDevTokenContent onMintSuccess={onClose} />
    </Modal>
  );
};

export default MintDevToken;

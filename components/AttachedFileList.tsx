"use client";

import { useState } from "react";
import { formatAttachmentSize, localAttachmentByteSize } from "@/lib/chat-attachments";
import { useI18n } from "@/hooks/useI18n";
import { AtelierIcon } from "./AtelierIcon";

/** The files a user attached to a chat message, shown as chips that expand to their text. */
export function AttachedFileList({ files }: { files: readonly { name: string; text: string }[] }) {
  const { t } = useI18n();
  const [openIndex, setOpenIndex] = useState<number | null>(null);

  return (
    <div className="message-attached-files">
      {files.map((file, index) => {
        const open = openIndex === index;
        const size = formatAttachmentSize(localAttachmentByteSize(file) ?? new TextEncoder().encode(file.text).length);
        return (
          <div key={`${file.name}-${index}`} className={`message-attached-file${open ? " is-open" : ""}`}>
            <button
              type="button"
              className="message-attached-file-head"
              aria-expanded={open}
              title={open ? t("i18n.collapse") : t("i18n.expand")}
              onClick={() => setOpenIndex(open ? null : index)}
            >
              <AtelierIcon kind="document" size={14} />
              <span className="message-attached-file-name">{file.name}</span>
              <span className="message-attached-file-size">{size}</span>
            </button>
            {open && <pre className="message-attached-file-body">{file.text}</pre>}
          </div>
        );
      })}
    </div>
  );
}

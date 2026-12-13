// Only the icons used by the desktop interface enter the offline bundle.
import plus from 'lucide-static/icons/plus.svg?raw'
import sidebar from 'lucide-static/icons/panel-left.svg?raw'
import close from 'lucide-static/icons/x.svg?raw'
import send from 'lucide-static/icons/arrow-up.svg?raw'
import chat from 'lucide-static/icons/message-square.svg?raw'
import folder from 'lucide-static/icons/folder-closed.svg?raw'
import folderOpen from 'lucide-static/icons/folder-open.svg?raw'
import home from 'lucide-static/icons/house.svg?raw'
import file from 'lucide-static/icons/file-text.svg?raw'
import book from 'lucide-static/icons/panels-top-left.svg?raw'
import panel from 'lucide-static/icons/panel-right.svg?raw'
import toggle from 'lucide-static/icons/chevrons-up-down.svg?raw'
import alert from 'lucide-static/icons/circle-alert.svg?raw'
import info from 'lucide-static/icons/info.svg?raw'
import drive from 'lucide-static/icons/hard-drive.svg?raw'
import history from 'lucide-static/icons/history.svg?raw'
import workflow from 'lucide-static/icons/workflow.svg?raw'
import move from 'lucide-static/icons/move.svg?raw'
import cursor from 'lucide-static/icons/mouse-pointer-2.svg?raw'
import squarePlus from 'lucide-static/icons/square-plus.svg?raw'
import at from 'lucide-static/icons/at-sign.svg?raw'
import check from 'lucide-static/icons/check.svg?raw'
import loader from 'lucide-static/icons/loader-circle.svg?raw'
import reopen from 'lucide-static/icons/rotate-ccw.svg?raw'
import terminal from 'lucide-static/icons/square-terminal.svg?raw'
import down from 'lucide-static/icons/chevron-down.svg?raw'
import arrow from 'lucide-static/icons/arrow-right.svg?raw'
import mail from 'lucide-static/icons/mail.svg?raw'
import webhook from 'lucide-static/icons/webhook.svg?raw'
import router from 'lucide-static/icons/git-fork.svg?raw'
import code from 'lucide-static/icons/code-xml.svg?raw'
import paperclip from 'lucide-static/icons/paperclip.svg?raw'
import search from 'lucide-static/icons/search.svg?raw'
import settings from 'lucide-static/icons/settings.svg?raw'
import arrowLeft from 'lucide-static/icons/arrow-left.svg?raw'
import cpu from 'lucide-static/icons/cpu.svg?raw'
import keyboard from 'lucide-static/icons/keyboard.svg?raw'
import expand from 'lucide-static/icons/maximize-2.svg?raw'
import codex from 'lucide-static/icons/braces.svg?raw'
import claude from 'lucide-static/icons/asterisk.svg?raw'
import effort from 'lucide-static/icons/gauge.svg?raw'
import palette from 'lucide-static/icons/palette.svg?raw'
import list from 'lucide-static/icons/list-tree.svg?raw'
import more from 'lucide-static/icons/ellipsis.svg?raw'
import messages from 'lucide-static/icons/messages-square.svg?raw'
import pencil from 'lucide-static/icons/pencil.svg?raw'
import share from 'lucide-static/icons/square-arrow-out-up-right.svg?raw'

const icons = {plus, sidebar, close, send, chat, folder, 'folder-open':folderOpen, home, file, book, panel, switch:toggle, alert, info, drive, history, workflow,
  move, cursor, 'square-plus':squarePlus, at, check, loader, reopen, terminal, down, arrow, email:mail, webhook, router, code, paperclip, search, palette, settings, 'arrow-left':arrowLeft, cpu, keyboard, expand, codex, claude, effort,
  list, more, messages, pencil, export:share}
export function paintIcons(root) {
 for (const slot of root.querySelectorAll('[data-icon]')) {
  slot.innerHTML = icons[slot.dataset.icon]
  slot.setAttribute('aria-hidden','true')
}
}
export function graphIcon(name) {
  const source = new DOMParser().parseFromString(icons[name], 'image/svg+xml').documentElement
  return document.importNode(source, true)
}

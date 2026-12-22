// ─── Text drawn by the operating system ───
// Tray menu, its one notification and the save dialogs. Everything inside the window is translated there.
// The window reports its language at start and on every change; until then this is English.

const EN = {
  show: 'Show Dashboard',
  hide: 'Hide Window',
  quit: 'Quit Sentinel Node Manager',
  stillRunning: 'Sentinel Node Manager is still running',
  stillRunningBody: 'Your node keeps running in the background. Right-click the tray icon to quit.',
  exportPhrase: 'Export recovery phrase',
  exportDiagnostics: 'Export diagnostics',
  exportLogs: 'Export container logs',
  exportEarnings: 'Export earnings',
  exportUsage: 'Export usage',
};

type MainText = typeof EN;

const TEXT: Record<string, MainText> = {
  en: EN,
  es: {
    show: 'Mostrar el panel',
    hide: 'Ocultar la ventana',
    quit: 'Salir de Sentinel Node Manager',
    stillRunning: 'Sentinel Node Manager sigue abierto',
    stillRunningBody: 'Tu nodo sigue funcionando en segundo plano. Haz clic derecho en el icono de la bandeja para salir.',
    exportPhrase: 'Exportar la frase de recuperación',
    exportDiagnostics: 'Exportar diagnóstico',
    exportLogs: 'Exportar los registros del contenedor',
    exportEarnings: 'Exportar las ganancias',
    exportUsage: 'Exportar el uso',
  },
  pt: {
    show: 'Mostrar o painel',
    hide: 'Ocultar a janela',
    quit: 'Sair do Sentinel Node Manager',
    stillRunning: 'O Sentinel Node Manager continua aberto',
    stillRunningBody: 'Seu nó continua rodando em segundo plano. Clique com o botão direito no ícone da bandeja para sair.',
    exportPhrase: 'Exportar a frase de recuperação',
    exportDiagnostics: 'Exportar diagnóstico',
    exportLogs: 'Exportar os logs do contêiner',
    exportEarnings: 'Exportar os ganhos',
    exportUsage: 'Exportar o uso',
  },
  fr: {
    show: 'Afficher le tableau de bord',
    hide: 'Masquer la fenêtre',
    quit: 'Quitter Sentinel Node Manager',
    stillRunning: 'Sentinel Node Manager est toujours ouvert',
    stillRunningBody: 'Votre nœud continue de fonctionner en arrière-plan. Faites un clic droit sur l’icône de la zone de notification pour quitter.',
    exportPhrase: 'Exporter la phrase de récupération',
    exportDiagnostics: 'Exporter les diagnostics',
    exportLogs: 'Exporter les journaux du conteneur',
    exportEarnings: 'Exporter les revenus',
    exportUsage: 'Exporter l’utilisation',
  },
  de: {
    show: 'Dashboard anzeigen',
    hide: 'Fenster ausblenden',
    quit: 'Sentinel Node Manager beenden',
    stillRunning: 'Sentinel Node Manager läuft weiter',
    stillRunningBody: 'Ihr Node läuft im Hintergrund weiter. Zum Beenden mit der rechten Maustaste auf das Symbol im Infobereich klicken.',
    exportPhrase: 'Wiederherstellungsphrase exportieren',
    exportDiagnostics: 'Diagnosedaten exportieren',
    exportLogs: 'Container-Protokolle exportieren',
    exportEarnings: 'Einnahmen exportieren',
    exportUsage: 'Nutzung exportieren',
  },
  ru: {
    show: 'Показать окно',
    hide: 'Скрыть окно',
    quit: 'Выйти из Sentinel Node Manager',
    stillRunning: 'Sentinel Node Manager продолжает работать',
    stillRunningBody: 'Нода работает в фоновом режиме. Чтобы выйти, щёлкните правой кнопкой по значку в области уведомлений.',
    exportPhrase: 'Экспорт фразы восстановления',
    exportDiagnostics: 'Экспорт диагностики',
    exportLogs: 'Экспорт журналов контейнера',
    exportEarnings: 'Экспорт доходов',
    exportUsage: 'Экспорт использования',
  },
  zh: {
    show: '显示主界面',
    hide: '隐藏窗口',
    quit: '退出 Sentinel Node Manager',
    stillRunning: 'Sentinel Node Manager 仍在运行',
    stillRunningBody: '您的节点继续在后台运行。右键点击托盘图标即可退出。',
    exportPhrase: '导出助记词',
    exportDiagnostics: '导出诊断信息',
    exportLogs: '导出容器日志',
    exportEarnings: '导出收益',
    exportUsage: '导出用量',
  },
  ja: {
    show: 'ダッシュボードを表示',
    hide: 'ウィンドウを隠す',
    quit: 'Sentinel Node Managerを終了',
    stillRunning: 'Sentinel Node Managerは動作中です',
    stillRunningBody: 'ノードはバックグラウンドで動き続けます。終了するには、トレイアイコンを右クリックしてください。',
    exportPhrase: 'リカバリーフレーズを書き出す',
    exportDiagnostics: '診断情報を書き出す',
    exportLogs: 'コンテナログを書き出す',
    exportEarnings: '収益を書き出す',
    exportUsage: '使用量をエクスポート',
  },
  ko: {
    show: '대시보드 표시',
    hide: '창 숨기기',
    quit: 'Sentinel Node Manager 종료',
    stillRunning: 'Sentinel Node Manager가 계속 실행 중입니다',
    stillRunningBody: '노드는 백그라운드에서 계속 실행됩니다. 종료하려면 트레이 아이콘을 마우스 오른쪽 버튼으로 클릭하세요.',
    exportPhrase: '복구 문구 내보내기',
    exportDiagnostics: '진단 정보 내보내기',
    exportLogs: '컨테이너 로그 내보내기',
    exportEarnings: '수익 내보내기',
    exportUsage: '사용량 내보내기',
  },
  fa: {
    show: 'نمایش داشبورد',
    hide: 'پنهان کردن پنجره',
    quit: 'خروج از Sentinel Node Manager',
    stillRunning: 'Sentinel Node Manager همچنان در حال اجراست',
    stillRunningBody: 'نود شما در پس‌زمینه به کار ادامه می‌دهد. برای خروج روی نماد نوار سیستم راست‌کلیک کنید.',
    exportPhrase: 'صدور عبارت بازیابی',
    exportDiagnostics: 'صدور اطلاعات عیب‌یابی',
    exportLogs: 'صدور لاگ‌های کانتینر',
    exportEarnings: 'صدور درآمد',
    exportUsage: 'خروجی گرفتن از مصرف',
  },
  ar: {
    show: 'عرض لوحة التحكم',
    hide: 'إخفاء النافذة',
    quit: 'إغلاق Sentinel Node Manager',
    stillRunning: 'ما زال Sentinel Node Manager يعمل',
    stillRunningBody: 'تواصل عقدتك العمل في الخلفية. انقر بالزر الأيمن على أيقونة شريط النظام للإغلاق.',
    exportPhrase: 'تصدير عبارة الاسترداد',
    exportDiagnostics: 'تصدير التشخيصات',
    exportLogs: 'تصدير سجلات الحاوية',
    exportEarnings: 'تصدير الأرباح',
    exportUsage: 'تصدير الاستخدام',
  },
};

let current: MainText = EN;
let currentCode = 'en';

/** Unknown codes are ignored: the value comes from the window. */
export function setMainLanguage(code: unknown): boolean {
  if (typeof code !== 'string' || !Object.hasOwn(TEXT, code)) return false;
  current = TEXT[code];
  currentCode = code;
  return true;
}

/** The language the window last chose ('en' until it says): the Simulation view opens in it. */
export const mainLanguage = (): string => currentCode;

export const mainText = (): MainText => current;
export const MAIN_LANGUAGES = Object.keys(TEXT);

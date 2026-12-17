Installeer en update Homey SDK v3-apps rechtstreeks vanaf GitHub op je Homey Pro (2023, 2026 & Pro Mini) of Homey Self-Hosted Server.

Geïnspireerd door Obtainium op Android biedt Obtainium voor Homey één overzichtelijk GitHub App Manager-apparaat, een snelle ingebouwde Web-UI, automatische GitHub update-controles, backup & herstel en uitgebreide Homey Flow-kaarten — volledig zonder terminal.

BELANGRIJKSTE FUNCTIES
- Installeer en update Homey-apps rechtstreeks vanaf GitHub (releases, tags of specifieke branches zoals main of sdk3).
- Installatie zonder terminal op Homey Pro via het ingebouwde SSH-experiment (regelt automatisch SSH-sleutel, NVM, Node.js, Homey CLI, Athom-login en selectie van de actieve Homey vanuit Pairing en Repareren).
- Optionele externe Docker-servermodus voor Homey Self-Hosted Server of een NAS.
- Gescheiden app-lijsten: een onderhouden standaardlijst (default_apps.json) en je eigen handmatige lijst (custom_apps.json) die nooit wordt overschreven.
- Ingebouwde lichtgewicht Web-UI (standaard poort 8088) met optionele wachtwoord-/tokenbeveiliging, gekleurde branch- en tag-badges, live installatielogs en Backup & Herstel met live controle op Homey.
- Slim controleschema: controleert standaard 1x per 24 uur op een willekeurig moment tussen 02:00 en 06:00 (volledig aanpasbaar in de apparaatinstellingen naar een eigen tijdvenster, vast interval of alleen handmatig/via Flow).
- Uitgebreide Flow-kaarten: triggers bij beschikbare updates, wijzigingen in de repo-lijst, geslaagde/mislukte installaties en backend-status, plus condities en acties om updates te automatiseren.

BELANGRIJKE WAARSCHUWING
Het installeren van een GitHub-app met hetzelfde App-ID als een officiële Homey App Store-app overschrijft de Store-versie en stopt automatische updates vanuit de Homey App Store voor die app. Wil je later weer officiële Store-updates ontvangen, installeer die app dan simpelweg opnieuw vanuit de Homey App Store.

VEREISTEN
- Homey Pro (2023, 2026 of Pro Mini) met Instellingen -> Experimenten -> SSH ingeschakeld, OF
- Homey Self-Hosted Server / NAS met de bijbehorende Docker-container (zie de GitHub-repository voor een kant-en-klare docker-compose.yml).

BRONCODE & ONDERSTEUNING
https://github.com/Radiotechniman/com.obtainium.rtm

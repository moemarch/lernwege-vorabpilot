# Lernwege mit Schulkonten testen

Im Vorabpilot meldet ihr euch mit zwei oder drei Schulkonten an. Eine Lehrkraft prüft ein Excel-Kompetenzraster, veröffentlicht es, erteilt den Zugriff pro Testprofil und teilt den Link. Die Lernenden bearbeiten den Test im Browser. Groq erzeugt die Aufgaben, Rückfragen und Auswertungsvorschläge live anhand des Rasters und der Antworten. Die Lehrkraft sieht abgeschlossene Diagnosen in der App.

Die Anmeldung läuft über Microsoft. Der Diagnosechat nutzt im Vorabpilot Groq. Ein Azure-Abonnement, SharePoint-Freigaben und Power-Automate-Flows sind für diesen Aufbau nicht erforderlich. Ob beide Schulkonten die App nutzen dürfen, zeigt der Anmeldetest in Abschnitt 3.

## 1. GitHub und die Testadresse vorbereiten

1. Entpacke `Lernwege-Microsoft-Teamtest.zip` auf deinem Computer.
2. Öffne [GitHub](https://github.com/new). Erstelle in deinem persönlichen Konto ein **privates** Repository, z. B. `lernwege-vorabpilot`, und aktiviere **Add a README file**. Ein persönliches Konto mit GitHub Free genügt bei verfügbarem Freikontingent.
3. Öffne in deinem neuen Repository **Add file → Upload files**. Ziehe die entpackten Dateien und Ordner gemeinsam in die Upload-Fläche. In der GitHub-Dateiliste müssen unter anderem `microsoft-trial.cjs` sowie `public`, `src` und `vendor` auf derselben Ebene zu sehen sein. Klicke **Commit changes**. Falls dein Computer `.devcontainer` beim Upload ausblendet, kannst du bei Schritt 5 im Terminal auf Node 24 umstellen. [GitHub zum Hochladen von Dateien](https://docs.github.com/en/repositories/working-with-files/managing-files/adding-a-file-to-a-repository)
4. Öffne **Code → Codespaces → Create codespace on main** mit zwei CPU-Kernen. Warte, bis sich die Editoransicht geöffnet hat.
5. Gib im Terminal Folgendes ein. Wenn `node --version` eine ältere Version als 22.13 zeigt, führe zuerst `nvm install 24` und `nvm use 24` aus.

   ```bash
   node --version
   npm ci --omit=dev
   node microsoft-trial.cjs --adresse
   ```

6. Kopiere die ausgegebene **Web-Umleitungs-URI**. Sie beginnt mit `https://` und endet auf `/auth/microsoft/callback`. Verwende für alle folgenden Schritte denselben Codespace.

## 2. Die Schulanmeldung einmal registrieren

1. Öffne das [Microsoft Entra Admin Center](https://entra.microsoft.com/) mit deinem **Schulkonto**. Prüfe oben rechts, ob die Schulorganisation ausgewählt ist. Öffne **Entra ID → App-Registrierungen → Neue Registrierung**. Fehlt der Button oder erscheint beim Speichern eine Berechtigungsfehlermeldung, springe zu Abschnitt 5.
2. Nenne die App `Lernwege – Vorabpilot`. Wähle **Nur Konten in diesem Organisationsverzeichnis (einzelner Mandant)**. Wähle bei **Umleitungs-URI** die Plattform **Web** und füge die exakte URI aus Schritt 1.6 ein. Klicke **Registrieren**.
3. Kopiere auf **Übersicht** die **Verzeichnis-ID (Mandant)** und die **Anwendungs-ID (Client)**. Öffne **API-Berechtigungen**. Falls dort standardmäßig **Microsoft Graph → User.Read** steht, entferne diesen Eintrag für diese Pilot-App. Die App fragt beim Login nur `openid` und `profile` an und ruft Microsoft Graph nicht auf. [Microsoft zur App-Registrierung](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app) · [Microsoft zu Umleitungs-URIs](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url)
4. Öffne **Zertifikate und Geheimnisse → Geheime Clientschlüssel → Neuer geheimer Clientschlüssel**. Wähle eine kurze Laufzeit, die den Testtermin abdeckt. Kopiere direkt den angezeigten **Wert** aus der Spalte **Wert**. Der Wert wird nur einmal vollständig angezeigt.
5. Öffne in einem anderen Tab [deine persönlichen GitHub-Codespaces-Einstellungen](https://github.com/settings/codespaces). Lege mit **New secret** je einen Eintrag an und wähle für jeden Eintrag das private Pilot-Repository als berechtigtes Repository.

   | Name des Secrets | Wert aus Microsoft Entra |
   | --- | --- |
   | `LERNWEGE_TENANT_ID` | Verzeichnis-ID (Mandant) |
   | `LERNWEGE_CLIENT_ID` | Anwendungs-ID (Client) |
   | `LERNWEGE_CLIENT_SECRET` | Wert des geheimen Clientschlüssels |

6. Stoppe den Codespace und öffne **denselben** erneut über [deine Codespaces](https://github.com/codespaces). So stehen die neuen Secrets im Terminal-Prozess bereit. Schlüssel bleiben in den GitHub-Einstellungen. [GitHub-Anleitung für Codespaces-Secrets](https://docs.github.com/en/codespaces/managing-your-codespaces/managing-your-account-specific-secrets-for-github-codespaces)

## 3. Zuerst beide Schulkonten testen

1. Starte im Codespace-Terminal den reinen Anmeldetest.

   ```bash
   node microsoft-trial.cjs --nur-login
   ```

2. Öffne unten im Editor **Ports**. Falls Port `8095` fehlt, klicke **Forward a Port** und gib `8095` ein. Klicke mit der rechten Maustaste auf Port `8095` und wähle **Port Visibility → Public**. Dadurch ist die Anmeldeseite über HTTPS erreichbar. Die App prüft die Anmeldung und die Freigabe auf dem Server. Das GitHub-Repository bleibt privat. [GitHub-Anleitung zur Portfreigabe](https://docs.github.com/en/codespaces/developing-in-a-codespace/forwarding-ports-in-your-codespace)
3. Öffne die im Terminal ausgegebene Adresse mit `/anmelden` selbst. Gib den Code für **Alex Demo** ein, klicke **Mit Microsoft anmelden** und wähle dein Schulkonto. Nach erfolgreicher Anmeldung siehst du **Microsoft-Anmeldung erfolgreich**.
4. Lass die zweite Person dieselbe Anmeldeadresse auf einem anderen Gerät oder in einem separaten Browserprofil öffnen. Gib ihr privat nur den Code für **Sam Demo**. Die Person meldet sich mit ihrem eigenen Schulkonto an und sieht ebenfalls die Erfolgsseite. Für einen dritten Test verwendest du **Kim Demo**. Jeder Code dient einmalig zur Verknüpfung. Bei den nächsten Anmeldungen bleibt das Codefeld leer.
5. Bei Microsoft-Meldungen wie **Administratorgenehmigung erforderlich**, **Benutzerzuweisung erforderlich** oder einem `AADSTS`-Fehler gehst du zu Abschnitt 5. Wenn beide Konten durchkommen, beende den Server mit **Strg+C** und fahre mit Abschnitt 4 fort.

## 4. Live-KI, Testlink und gespeichertes Ergebnis ausprobieren

1. Erstelle auf [GroqCloud](https://console.groq.com/keys) im kostenlosen Tarif einen API-Schlüssel. Lege in [GitHub Codespaces](https://github.com/settings/codespaces) wie in Schritt 2.5 das Secret `GROQ_API_KEY` für dasselbe Repository an. Starte denselben Codespace neu. Nutzt fiktive Unterrichtsinhalte und Antworten. Der Modellanbieter erhält die Rasterinhalte und Antworten, die gerade für die Diagnose gebraucht werden. Microsoft-Kontodaten bleiben getrennt davon. [Groq-Modelllimits](https://console.groq.com/docs/rate-limits)
2. Starte im Terminal die vollständige App. Prüfe unter **Ports** erneut die Sichtbarkeit von `8095`.

   ```bash
   node microsoft-trial.cjs
   ```

3. Melde dich über die im Terminal ausgegebene Adresse mit deinem Schulkonto an. Klicke **Beispielraster prüfen** oder wähle ein fiktives Raster im mitgelieferten Excel-Format. Prüfe die Vorschau und klicke **Raster veröffentlichen**.
4. Suche das veröffentlichte Raster. Klicke bei **Sam Demo** auf **Freigeben**. Kopiere den **Testlink** über **Link kopieren** und sende ihn der zweiten Person. Falls Sam noch als unverknüpft erscheint, lade deine Ansicht nach Sams erfolgreicher Anmeldung neu.
5. Sam öffnet den Testlink in Chrome oder Edge und meldet sich bei Bedarf mit Microsoft an. Die erste Diagnosefrage erscheint automatisch. Sam antwortet bis **Diagnose abgeschlossen**. Wer einen freigegebenen Link an Kim weiterleitet, verschafft Kim dadurch keinen Zugriff. Für die Zugriffsprobe kann Kim sich anmelden und denselben Link öffnen. Lernwege zeigt **Test noch nicht freigegeben**.
6. Lade die Lehrkraftansicht neu. Unter **Diagnose-Ergebnisse** erscheinen Sam und die verwendete Rasterversion. Prüfe die vorgeschlagene Einstufung, die Beobachtungen und die nächsten Schritte. Wenn du Kim danach ebenfalls freigibst, kann Kim mit anderen erfundenen Antworten testen. Die Ergebnisse erscheinen getrennt.
7. Für eine Speicherprobe beendest du den Server mit **Strg+C**, startest `node microsoft-trial.cjs` erneut im selben Codespace und meldest dich wieder an. Die verknüpften Testprofile, Freigaben, Raster und Ergebnisse liegen in `data/microsoft-trial.sqlite`. Sie bleiben im selben Codespace erhalten, bis dieser gelöscht wird.

Stoppe nach dem Termin den Codespace. Der Testlink funktioniert, während der Codespace und der Server laufen. Entscheide vor dem Löschen des Codespaces, ob du die lokale Pilotdatenbank noch für die Projektbesprechung brauchst. GitHub und Groq haben Freikontingente. Prüfe vor dem Start, ob dir GitHub das verbleibende Kontingent anzeigt und ob ein Zahlungsbudget aktiv ist. Pro Serverstart erlaubt die App höchstens 60 Modellaufrufe. [GitHub Codespaces-Abrechnung](https://docs.github.com/en/billing/concepts/product-billing/github-codespaces) · [Groq Free-Limits](https://console.groq.com/docs/rate-limits)

## 5. Falls Microsoft die Schulanmeldung blockiert

Kopiere den Wortlaut und, falls vorhanden, den `AADSTS`-Fehlercode. Ergänze, ob der Fehler bereits beim Anlegen der App oder erst bei der Anmeldung der Lehrkraft bzw. des Lernenden erscheint. Teile keine Passwörter, Clientschlüssel, Kopplungscodes oder vollständigen Anmelde-URLs.

Für die SIT genügt dann eine gezielte Anfrage. Zum Beispiel so.

> Wir möchten die Microsoft-Anmeldung für einen kleinen Lernwege-Test prüfen. Könnt ihr die App „Lernwege – Vorabpilot“ für mein Schulkonto und ein bis zwei Lernendenkonten zulassen? Die Web-App nutzt nur die Microsoft-Anmeldung (`openid`, `profile`). Sie braucht keinen Zugriff auf SharePoint, Teams oder Microsoft Graph. Die Testadresse für die Rückleitung und den genauen Fehlercode reiche ich mit. Falls bei uns nur die IT App-Registrierungen anlegen darf, könnt ihr diese eine App im Schulkonto-Verzeichnis anlegen.

Die Schulanmeldung kann ohne SIT klappen, wenn eure Organisation das Anlegen der App und die Anmeldung der Testkonten erlaubt. Bei erforderlicher Benutzerzuweisung kann die SIT den Zugriff auf genau diese Testkonten begrenzen. [Microsoft zur Benutzerzustimmung](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/configure-user-consent) · [Microsoft zur App-Zuweisung](https://learn.microsoft.com/en-us/entra/identity-platform/howto-restrict-your-app-to-a-set-of-users)

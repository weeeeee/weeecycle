# WeeeCycle calendar sync setup

Do this on a computer after the website change is live. It takes about 10 minutes. This is a separate script from the one that connects the bookkeeping sheet.

1. The website host, Railway, needs a long random password saved under the name **CALENDAR_SYNC_SECRET**. Use a different password from the bookkeeping script. Until that password is saved, the website sync endpoint stays off and returns 503.
2. While signed in as **steve@weeecycle.net**, open [script.google.com](https://script.google.com) and click **New project**. Name it **WeeeCycle calendar sync**. Delete the text in the editor, paste in **Code.gs**, and click Save.
3. Next to **Services** on the left, click **+**, choose **Google Calendar API**, and click **Add**.
4. Click the gear for **Project Settings**. Under **Script Properties**, click **Add script property**. Enter **CALENDAR_SYNC_SECRET** as the name and the same password as the value, then save.
5. Go back to the editor, choose **setupCalendarSync** from the function menu at the top, and click **Run**. Allow Google to let the script read the calendar, connect to the website, and run on a schedule.

You do not need to deploy this script as a web app or copy a web link. After it runs, it starts checking automatically every 10 minutes. The first run brings in upcoming bookings and skips past appointments.

Also add one required question to the existing booking page:

> Visit type (start with REPAIR, PICKUP, or DONATION)

Make the phone number a required field. Keep the existing booking page and its link.

To correct a booking, add **[DONATION]**, **[REPAIR]**, or **[PICKUP]** to the beginning of its Google Calendar title.
